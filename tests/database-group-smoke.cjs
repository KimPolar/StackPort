const assert = require('node:assert/strict');
const { once } = require('node:events');
const { createServer } = require('node:net');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { chromium } = require(process.env.STACKPORT_PLAYWRIGHT_PATH || 'playwright');

const root = process.env.STACKPORT_TEST_ROOT;
const data = process.env.STACKPORT_DATA_DIR;
assert.ok(root && data && path.resolve(data).startsWith(path.resolve(root) + path.sep));
const named = name => ({ name, exact: true });
const bulk = text => `$${Buffer.byteLength(text)}\r\n${text}\r\n`;

// Only the commands issued by a read-only fixture connection are implemented here.
async function redisFixture(key, firstInfoGate) {
  const sockets = new Set();
  const unexpected = [];
  let accepted = 0;
  const server = createServer(socket => {
    accepted++;
    sockets.add(socket);
    socket.on('error', () => {});
    socket.once('close', () => sockets.delete(socket));
    let buffer = '';
    socket.on('data', chunk => {
      buffer += chunk.toString('utf8');
      while (buffer.includes('\r\n')) {
        const header = buffer.indexOf('\r\n');
        const count = Number(buffer.slice(1, header));
        if (buffer[0] !== '*' || !Number.isInteger(count) || count < 1 || count > 12) return socket.destroy();
        const args = [];
        let offset = header + 2;
        for (let i = 0; i < count; i++) {
          const end = buffer.indexOf('\r\n', offset);
          if (end === -1) return;
          const length = Number(buffer.slice(offset + 1, end));
          if (buffer[offset] !== '$' || !Number.isInteger(length) || length < 0 || length > 1024) return socket.destroy();
          const start = end + 2;
          if (buffer.length < start + length + 2) return;
          args.push(buffer.slice(start, start + length));
          offset = start + length + 2;
        }
        buffer = buffer.slice(offset);
        switch (args[0]) {
          case 'INFO': {
            const reply = bulk(args[1] === 'cluster' ? 'cluster_enabled:0\r\n' : 'redis_version:7.2.0\r\n');
            if (firstInfoGate) {
              void firstInfoGate.then(() => { if (!socket.destroyed) socket.write(reply); });
              firstInfoGate = null;
            } else socket.write(reply);
            break;
          }
          case 'COMMAND': socket.write('*2\r\n$-1\r\n$-1\r\n'); break;
          case 'SCAN': socket.write(`*2\r\n${bulk('0')}*1\r\n${bulk(key)}`); break;
          case 'DBSIZE': socket.write(':1\r\n'); break;
          default:
            unexpected.push(args[0]);
            socket.write('-ERR unsupported fixture command\r\n');
        }
      }
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { port: server.address().port, sockets, unexpected, admitted: () => accepted,
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise(resolve => server.close(resolve));
    },
  };
}

async function verify(page, dev, prod, releaseDevLogin) {
  const errors = [];
  page.on('pageerror', error => errors.push(String(error)));
  const invoke = (command, args) => page.evaluate(({ command, args }) => window.__TAURI_INTERNALS__.invoke(command, args), { command, args });
  const { id: projectId } = await invoke('create_project', { name: 'DB 그룹 접속 검증' });
  const other = await invoke('create_project', { name: '별도 DB 프로젝트' });
  const file = path.join(root, 'group.sqlite');
  const db = new DatabaseSync(file);
  db.exec('CREATE TABLE group_fixture (value INTEGER); INSERT INTO group_fixture VALUES (29)');
  db.close();
  const sqlite = await invoke('create_sqlite_profile', { projectId, name: '검증 파일', path: file, environment: 'DEV' });
  const wideTabNames = ['첫 번째', '두 번째'].map(prefix => `${prefix} 화면에 들어오도록 가로 스크롤을 확인하는 SQLite 연결 탭`);
  for (const name of wideTabNames) {
    await invoke('create_sqlite_profile', { projectId, name, path: file, environment: 'DEV' });
  }
  const create = (name, port, environment) => invoke('create_redis_profile', { projectId, input: {
    name, host: '127.0.0.1', port, database: 0, username: '', environment, tls: false, ca_path: null,
  } });
  const first = await create('검증 개발', dev.port, 'DEV');
  const second = await create('검증 운영', prod.port, 'PROD');
  for (const name of ['SQL 작업 1', 'SQL 작업 2']) {
    await invoke('create_postgres_profile', { projectId: other.id, input: {
      name, host: 'localhost', port: 5432, database: 'fixture', username: 'fixture', environment: 'DEV', ca_path: null,
    } });
  }
  await invoke('write_workspace_group', { projectId, write: { kind: 'create', name: 'DB 테스트' } });
  const [group] = await invoke('list_workspace_groups', { projectId });
  for (const target of [{ kind: 'sqlite', profile_id: sqlite.id }, { kind: 'redis', profile_id: first.id }, { kind: 'redis', profile_id: second.id }]) {
    await invoke('change_workspace_group_memberships', { projectId, target, addTo: [group.id], removeFrom: [], sessionId: null });
  }

  await page.reload();
  const projects = page.getByLabel('프로젝트', { exact: true });
  await projects.selectOption(projectId);
  const explorer = page.getByRole('complementary', named('작업 공간 탐색기'));
  const button = name => explorer.getByRole('button', named(name));
  const tabs = page.getByRole('tablist', named('데이터베이스 연결 탭'));
  const tab = name => tabs.getByRole('tab', named(name));
  const tabStatus = (name, status) => page.locator(`[role="tab"][aria-label="${name}"] [data-connection-status="${status}"]`);
  const tabLabels = () => tabs.getByRole('tab').evaluateAll(items => items.map(item => item.getAttribute('aria-label')));
  const manage = page.getByRole('button', named('DB 탭 관리'));
  const manager = page.getByRole('dialog', named('DB 탭 관리'));
  const managerButton = name => manager.getByRole('button', named(name));
  const redis = page.getByRole('dialog', named('Redis 연결'));

  await button('검증 파일 DEV').click();
  await tab('SQLite 검증 파일').waitFor();
  const sqliteEditor = page.getByRole('textbox', named('SQL 쿼리'));
  await sqliteEditor.fill('SELECT value FROM group_fixture');
  await button('Redis 검증 개발 열기').click();
  await tab('Redis 검증 개발').waitFor();
  await tabStatus('Redis 검증 개발', 'idle').waitFor();
  assert.equal(await redis.count(), 0);
  assert.equal(dev.admitted(), 0);
  await page.getByRole('button', named('Redis 연결')).click();
  await redis.getByRole('button', named('연결')).click();
  await tabStatus('Redis 검증 개발', 'connecting').waitFor();
  releaseDevLogin();
  await page.getByRole('button', named('fixture-development')).waitFor();
  await button('Redis 검증 운영 열기').click();
  await tab('Redis 검증 운영').waitFor();
  await tabStatus('Redis 검증 운영', 'idle').waitFor();
  await tabStatus('Redis 검증 개발', 'connected').waitFor();
  assert.equal(await redis.count(), 0);
  assert.equal(prod.admitted(), 0);
  await tab('SQLite 검증 파일').click();
  assert.equal(await sqliteEditor.inputValue(), 'SELECT value FROM group_fixture');
  assert.deepEqual(await tabLabels(), ['SQLite 검증 파일', 'Redis 검증 개발', 'Redis 검증 운영']);
  assert.equal(dev.sockets.size, 1);
  const viewport = await page.context().newCDPSession(page);
  try {
    await viewport.send('Emulation.setDeviceMetricsOverride', { width: 760, height: 720, deviceScaleFactor: 1, mobile: false });
    for (const name of wideTabNames) await button(`${name} DEV`).click();
    const wideTab = tab(`SQLite ${wideTabNames[1]}`);
    await wideTab.waitFor();
    assert.equal(await tabs.evaluate(list => list.scrollWidth > list.clientWidth), true);
    const [list, active] = await Promise.all([tabs.boundingBox(), wideTab.boundingBox()]);
    assert.ok(list && active && active.x >= list.x - 1 && active.x + active.width <= list.x + list.width + 1,
      'Opening from the explorer brings the selected DB tab into view.');
  } finally {
    await viewport.send('Emulation.clearDeviceMetricsOverride');
    await viewport.detach();
  }
  await button('검증 파일 DEV').click();
  for (const name of wideTabNames) {
    await tab(`SQLite ${name}`).press('Delete');
    await tab(`SQLite ${name}`).waitFor({ state: 'detached' });
  }
  await tab('Redis 검증 운영').press('Delete');
  await tab('Redis 검증 운영').waitFor({ state: 'detached' });

  await button('여러 연결 선택').click();
  for (const name of ['SQLite 검증 파일', 'Redis 검증 개발', 'Redis 검증 운영']) {
    await explorer.getByRole('checkbox', named(`${name} 선택`)).check();
  }
  await button('DB 그룹 접속').click();
  await tab('SQLite 검증 파일').waitFor();
  assert.equal(await tabs.getByRole('tab').count(), 3);
  assert.equal(await tab('SQLite 검증 파일').getAttribute('aria-selected'), 'true');
  await explorer.getByRole('button', named('group_fixture')).waitFor();
  assert.equal(dev.admitted(), 1);
  assert.equal(prod.admitted(), 0);

  await tab('SQLite 검증 파일').press('ArrowRight');
  assert.equal(await tab('Redis 검증 개발').evaluate(element => element === document.activeElement), true);
  await page.keyboard.press('Enter');
  await page.getByRole('button', named('fixture-development')).waitFor();
  assert.equal(dev.sockets.size, 1);

  await tab('Redis 검증 운영').click();
  await redis.getByText('검증 운영 · PROD', { exact: true }).waitFor();
  const connect = redis.getByRole('button', named('연결'));
  assert.equal(await connect.isDisabled(), true);
  assert.equal(prod.admitted(), 0);
  await redis.getByLabel('운영 환경 확인', { exact: true }).fill('PROD');
  await connect.click();
  await page.getByRole('button', named('fixture-production')).waitFor();
  assert.equal(prod.sockets.size, 1);
  assert.equal(dev.sockets.size, 1);
  await tab('Redis 검증 개발').click();
  await page.getByRole('button', named('fixture-development')).waitFor();
  assert.equal(await redis.count(), 0);
  assert.equal(dev.admitted(), 1);

  const quick = page.getByRole('dialog', named('빠른 연결'));
  const quickButton = page.getByRole('button', named('빠른 연결'));
  await quickButton.click();
  await quick.getByLabel('연결 주소').fill(`redis://127.0.0.1:${dev.port}/0`);
  await quick.getByRole('button', named('검증 개발 DEV')).click();
  await page.getByRole('button', named('fixture-development')).waitFor();
  assert.equal(dev.admitted(), 1);
  await quickButton.click();
  await quick.getByLabel('연결 주소').fill(`rediss://127.0.0.1:${dev.port}/0`);
  assert.equal(await quick.getByRole('button', named('검증 개발 DEV')).count(), 0);
  await quick.getByRole('button', named('취소')).click();

  await tab('Redis 검증 운영').press('Shift+F10');
  await managerButton('탭 고정').click();
  assert.equal(await managerButton('오른쪽으로 이동').isDisabled(), true);
  await managerButton('닫기').click();
  assert.equal(await tab('Redis 검증 운영').getAttribute('aria-description'), '고정한 탭 · 연결됨');
  assert.deepEqual(await tabLabels(), ['Redis 검증 운영', 'SQLite 검증 파일', 'Redis 검증 개발']);
  assert.equal(await tab('Redis 검증 개발').getAttribute('aria-selected'), 'true');
  await tab('Redis 검증 개발').press('Alt+ArrowLeft');
  assert.deepEqual(await tabLabels(), ['Redis 검증 운영', 'Redis 검증 개발', 'SQLite 검증 파일']);
  await tab('Redis 검증 개발').press('Alt+ArrowLeft');
  assert.deepEqual(await tabLabels(), ['Redis 검증 운영', 'Redis 검증 개발', 'SQLite 검증 파일']);
  await tab('SQLite 검증 파일').dragTo(tab('Redis 검증 개발'));
  assert.deepEqual(await tabLabels(), ['Redis 검증 운영', 'SQLite 검증 파일', 'Redis 검증 개발']);
  assert.equal(dev.sockets.size, 1);
  assert.equal(prod.sockets.size, 1);

  const devSocket = [...dev.sockets][0];
  await tab('Redis 검증 개발').press('Delete');
  await tab('Redis 검증 개발').waitFor({ state: 'detached' });
  if (!devSocket.closed) await once(devSocket, 'close', { signal: AbortSignal.timeout(8000) });
  assert.equal(prod.sockets.size, 1);
  await manage.click();
  await managerButton('Redis 검증 개발 다시 열기').click();
  await redis.getByText('검증 개발 · DEV', { exact: true }).waitFor();
  await redis.getByRole('button', named('닫기')).click();
  assert.equal(dev.admitted(), 1);
  await tab('Redis 검증 개발').press('Delete');
  await tab('Redis 검증 개발').waitFor({ state: 'detached' });
  await button('DB 테스트 DB 그룹 접속').click();
  await tab('Redis 검증 개발').waitFor();
  assert.equal(await tabs.getByRole('tab').count(), 3);
  if (await tab('Redis 검증 개발').getAttribute('aria-selected') === 'true') {
    await redis.getByText('검증 개발 · DEV', { exact: true }).waitFor();
    await redis.getByRole('button', named('닫기')).click();
  }
  await tab('Redis 검증 운영').click();
  await page.getByRole('button', named('fixture-production')).waitFor();
  assert.equal(prod.admitted(), 1);
  const previousSocket = [...prod.sockets][0];
  await button('선택 해제').click();
  await explorer.getByRole('checkbox', named('Redis 검증 운영 선택')).check();
  await button('이름 변경…').click();
  const rename = page.getByRole('dialog', named('연결 이름 일괄 변경'));
  await rename.getByRole('textbox', named('Redis 검증 운영 새 이름')).fill('이름 변경 운영');
  await rename.getByRole('button', named('이름 1개 변경')).click();
  await rename.getByRole('status').getByText('연결 1개의 이름을 변경했습니다.', { exact: true }).waitFor();
  await rename.getByRole('button', named('완료')).click();
  const renamedTab = tab('Redis 이름 변경 운영');
  await renamedTab.waitFor();
  assert.equal(await renamedTab.getAttribute('aria-selected'), 'true');
  assert.equal(await renamedTab.getAttribute('aria-description'), '고정한 탭 · 연결 전');
  if (!previousSocket.closed) await once(previousSocket, 'close', { signal: AbortSignal.timeout(8000) });
  assert.equal(await redis.count(), 0);
  assert.equal(prod.admitted(), 1);
  await renamedTab.click();
  await redis.getByText('이름 변경 운영 · PROD', { exact: true }).waitFor();
  assert.equal(await connect.isDisabled(), true);
  await redis.getByLabel('운영 환경 확인', { exact: true }).fill('PROD');
  await connect.click();
  await page.getByRole('button', named('fixture-production')).waitFor();
  assert.equal(prod.admitted(), 2);
  [...prod.sockets][0].destroy();
  await page.getByRole('region', named('Redis 키 탐색')).getByRole('button', named('검색')).click();
  await tabStatus('Redis 이름 변경 운영', 'error').waitFor();
  await page.getByRole('button', named('Redis 연결')).click();
  await redis.getByLabel('운영 환경 확인', { exact: true }).fill('PROD');
  await connect.click();
  await tabStatus('Redis 이름 변경 운영', 'connected').waitFor();
  assert.equal(prod.admitted(), 3);
  const prodSocket = [...prod.sockets][0];
  await projects.selectOption(other.id);
  await tabs.waitFor({ state: 'detached' });
  await manage.waitFor({ state: 'detached' });
  if (!prodSocket.closed) await once(prodSocket, 'close', { signal: AbortSignal.timeout(8000) });

  await button('여러 연결 선택').click();
  await button('모두 선택').click();
  await button('DB 그룹 접속').click();
  const postgres = page.getByRole('dialog', named('PostgreSQL 연결'));
  const sql = page.getByRole('textbox', named('PostgreSQL SQL 쿼리'));
  await postgres.getByRole('button', named('취소')).click();
  await page.getByRole('button', named('SQL 편집기')).click();
  await sql.fill('SELECT 1');
  const firstEditor = await sql.getAttribute('id');
  await tab('PostgreSQL SQL 작업 2').click();
  await postgres.getByRole('button', named('취소')).click();
  await page.getByRole('button', named('SQL 편집기')).click();
  await sql.fill('SELECT 2');
  assert.notEqual(await sql.getAttribute('id'), firstEditor);
  await tab('PostgreSQL SQL 작업 1').click();
  assert.equal(await sql.inputValue(), 'SELECT 1');
  assert.equal(await postgres.count(), 0);

  await manage.click();
  await managerButton('탭 고정').click();
  page.once('dialog', dialog => dialog.dismiss());
  await managerButton('고정하지 않은 탭 닫기 (1)').click();
  await manager.waitFor();
  page.once('dialog', dialog => dialog.accept());
  await managerButton('고정하지 않은 탭 닫기 (1)').click();
  await tab('PostgreSQL SQL 작업 2').waitFor({ state: 'detached' });
  assert.equal(await sql.inputValue(), 'SELECT 1');
  await manage.click();
  await managerButton('PostgreSQL SQL 작업 2 다시 열기').click();
  await postgres.getByRole('button', named('취소')).click();
  await page.getByRole('button', named('SQL 편집기')).click();
  assert.equal(await sql.inputValue(), 'SELECT 2');

  assert.deepEqual([...dev.unexpected, ...prod.unexpected, ...errors], []);
}

async function main() {
  const devLogin = Promise.withResolvers();
  const dev = await redisFixture('fixture-development', devLogin.promise);
  const prod = await redisFixture('fixture-production');
  const browser = await chromium.connectOverCDP(process.env.STACKPORT_CDP_URL);
  try {
    const page = browser.contexts()[0].pages()[0];
    await page.waitForFunction(() => typeof window.__TAURI_INTERNALS__?.invoke === 'function');
    await verify(page, dev, prod, devLogin.resolve);
    console.log('Windows database tabs passed, including individual and grouped opens, connection status, recovery, isolation, and reopened SQL drafts.');
  } finally {
    devLogin.resolve();
    await browser.close();
    await Promise.all([dev.close(), prod.close()]);
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
