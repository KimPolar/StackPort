// Windows only. Uses a fresh workspace, local fixture servers and synthetic data.
const assert = require('node:assert/strict');
const { createHash, generateKeyPairSync, randomUUID } = require('node:crypto');
const { once } = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { Server, utils } = require('ssh2');
const { chooseDatabase } = require('./database-picker.cjs');
const { runDatabaseWorkspace } = require('./database-workspace.cjs');

const root = process.env.STACKPORT_TEST_ROOT;
const host = '127.0.0.1';
const username = 'privatejournal-user';
const password = 'privatejournal-password';
const named = name => ({ name, exact: true });
const button = (parent, name) => parent.getByRole('button', named(name));

function sanitized(value) {
  const json = typeof value === 'string' ? value : JSON.stringify(value);
  assert.doesNotMatch(json, /privatejournal|127\.0\.0\.1|localhost|SHA256:|\.sqlite|https?:\/\//i);
  assert.doesNotMatch(json, /"(?:detail|host|port|origin|target|addresses|output|headers|path|username|password|secret|fingerprint|sql)"\s*:/i);
  assert.ok(!json.includes(JSON.stringify(root).slice(1, -1)), 'Unexpected workspace path');
}

function checkReceipt(result, recorded, code, component) {
  const receipt = result.diagnostic;
  assert.ok(receipt?.id && receipt.steps.length);
  sanitized(receipt);
  assert.equal(receipt.recorded, recorded);
  if (component) assert.equal(receipt.component, component);
  assert.ok(Number.isFinite(receipt.elapsed_ms) && receipt.elapsed_ms >= 0);
  const failures = receipt.steps.filter(step => step.failure);
  if (!code) assert.equal(failures.length, 0);
  else {
    assert.equal(failures.length, 1);
    const { phase, failure } = failures[0];
    assert.ok(phase && failure.action && failure.retry);
    assert.equal(failure.code, code);
  }
  return receipt;
}

async function checkSftp(invoke) {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs1', format: 'pem' } });
  const fingerprint = 'SHA256:' + createHash('sha256').update(utils.parseKey(privateKey).getPublicSSH()).digest('base64').replace(/=+$/, '');
  const clients = new Set();
  let attempts = 0, subsystems = 0, directories = 0;
  const server = new Server({ hostKeys: [privateKey] }, client => {
    clients.add(client);
    client.on('error', () => {});
    client.once('close', () => clients.delete(client));
    client.on('authentication', auth => {
      if (auth.method === 'password') attempts++;
      if (auth.method === 'password' && auth.username === username && auth.password === password) auth.accept();
      else auth.reject(['password']);
    });
    client.on('ready', () => client.on('session', accept => {
      accept().on('sftp', (open, reject) => {
        if (++subsystems === 1) return reject();
        const files = open();
        files.on('REALPATH', id => {
          directories++;
          files.status(id, utils.sftp.STATUS_CODE.PERMISSION_DENIED, '/privatejournal/home/denied');
        });
      });
    }));
  }).listen(0, host);
  await once(server, 'listening');
  try {
    const port = server.address().port;
    const review = await invoke('inspect_ssh_host', { host, port });
    assert.ok(review.keys.some(key => key.fingerprint === fingerprint));
    await invoke('trust_ssh_host', { token: review.token, fingerprint, confirmation: '' });
    const test = secret => invoke('test_ssh_connection', {
      access: 'sftp', target: { kind: 'direct', host, port, username },
      authentication: { kind: 'password', password: secret },
    });
    const auth = checkReceipt(await test('privatejournal-wrong'), true, 'SSH_AUTH_FAILED', 'SFTP');
    assert.equal(attempts, 1);
    assert.equal(subsystems, 0);
    const subsystem = checkReceipt(await test(password), true, 'SFTP_START_FAILED', 'SFTP');
    assert.equal(attempts, 2);
    assert.equal(subsystems, 1);
    assert.equal(directories, 0);
    const folder = checkReceipt(await test(password), true, 'SFTP_DIRECTORY_FAILED', 'SFTP');
    assert.equal(attempts, 3);
    assert.equal(subsystems, 2);
    assert.ok(directories > 0);
    assert.deepEqual([auth, subsystem, folder].map(entry => entry.steps.at(-1).phase),
      ['사용자 인증', 'SFTP 서브시스템', '시작 폴더 경로 확인 (REALPATH)']);
    return [auth, subsystem, folder];
  } finally {
    for (const client of clients) client.end();
    await new Promise(resolve => server.close(resolve));
  }
}

async function checkNetwork(invoke, setLevel) {
  const server = http.createServer().listen(0, host);
  await once(server, 'listening');
  const port = server.address().port;
  const tcp = () => invoke('diagnose_ssh_network', { host, port });
  const receipts = [];
  try {
    checkReceipt(await tcp(), false, null, 'DNS·TCP');
    await setLevel('all');
    receipts.push(checkReceipt(await tcp(), true, null, 'DNS·TCP'));
    const route = await invoke('run_route_diagnostic', { tool: 'trace', family: 'ipv4', target: host });
    assert.equal(route.exit_code, 0);
    assert.ok(route.output.includes(host));
    receipts.push(checkReceipt(route, true, null, '경로 추적'));
    async function probe(changeLevel) {
      const request = once(server, 'request');
      const operation = invoke('run_web_diagnostic', {
        address: 'http://' + host + ':' + port + '/privatejournal/path?q=privatejournal-secret', method: 'HEAD', samples: 1,
      });
      const [, response] = await Promise.race([request, operation.then(() => assert.fail('HTTP fixture received no request'))]);
      // A check that began before logging was disabled must not reappear
      // after enabling it again while the response is still pending.
      if (changeLevel) {
        await setLevel('off');
        await setLevel('all');
      }
      response.writeHead(200, { 'X-PrivateJournal': 'privatejournal-value', Connection: 'close' });
      response.end();
      const web = await operation;
      assert.ok(web.samples[0].headers.some(header => header.value === 'privatejournal-value'));
      return checkReceipt(web, !changeLevel, null, 'HTTP');
    }
    await probe(true);
    receipts.push(await probe(false));
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await setLevel('errors');
  }
  const closed = await tcp();
  assert.notEqual(closed.tcp.status, 'connected');
  receipts.push(checkReceipt(closed, true, 'TCP_' + closed.tcp.status.toUpperCase(), 'DNS·TCP'));
  return receipts;
}

async function verifyApprovals(invoke, entries) {
  const preview = ids => invoke('preview_diagnostic_report', { ids });
  const save = (token, destination) => invoke('save_diagnostic_report', { token, destination });
  const [first, second] = entries;
  const destination = path.join(root, 'no-approval.json');
  await assert.rejects(preview([]));
  await assert.rejects(preview([first.id, first.id]));
  await assert.rejects(preview([second.id, randomUUID()]));
  const superseded = await preview([first.id]);
  const current = await preview([second.id]);
  assert.deepEqual(JSON.parse(current.json).entries, [second]);
  await assert.rejects(save(superseded.token, destination));
  await assert.rejects(save(current.token, 'relative-diagnostic.json'));
  await assert.rejects(save(current.token, destination));
  const invalid = await preview([first.id]);
  const forbidden = path.join(root, 'unexpected.txt');
  await assert.rejects(save(invalid.token, forbidden));
  assert.ok(!fs.existsSync(forbidden));
  const existing = path.join(root, 'existing.json');
  fs.writeFileSync(existing, '{}', { flag: 'wx' });
  const collision = await preview([first.id]);
  await assert.rejects(save(collision.token, existing));
  assert.equal(fs.readFileSync(existing, 'utf8'), '{}');
  await assert.rejects(save(collision.token, destination));
  assert.ok(!fs.existsSync(destination));
  assert.ok(!fs.readdirSync(root).some(file => file.startsWith('.stackport-diagnostic-')));
}

async function verifyUi(page, invoke, entries) {
  await page.keyboard.press('Control+Shift+P');
  const palette = page.getByRole('dialog', named('명령 팔레트'));
  await palette.getByRole('combobox', named('명령 검색')).fill('진단 기록');
  await palette.getByRole('option', { name: /진단 기록/ }).first().click();
  const dialog = page.getByRole('dialog', named('진단 기록'));
  const list = dialog.getByRole('region', named('진단 목록'));
  const detail = dialog.getByRole('region', named('진단 상세'));
  const level = dialog.getByRole('combobox', named('기록 수준'));
  const scope = dialog.getByRole('combobox', named('저장 범위'));
  const openPreview = button(dialog, 'JSON 미리보기');
  const save = button(dialog, 'JSON 저장');
  const clear = button(dialog, '기록 지우기');
  const shoot = name => dialog.screenshot({ path: path.join(root, 'diagnostic-' + name + '.png') });
  const rows = list.getByRole('button');
  await detail.getByText(entries[0].id, { exact: true }).waitFor();
  assert.equal(await rows.count(), entries.length);
  assert.equal(await level.inputValue(), 'errors');
  assert.equal(await scope.inputValue(), 'selected');
  await rows.first().focus();
  await page.keyboard.press('ArrowDown');
  const target = entries[1];
  await detail.getByText(target.id, { exact: true }).waitFor();
  assert.equal(await rows.nth(1).getAttribute('aria-pressed'), 'true');
  const failure = target.steps.at(-1).failure;
  assert.equal(failure.code, 'SFTP_START_FAILED');
  for (const text of [failure.code, failure.retry, failure.action]) await detail.getByText(text, { exact: true }).waitFor();
  sanitized(await dialog.innerText());
  await shoot('journal');
  await page.setViewportSize({ width: 414, height: 635 });
  const picker = dialog.getByRole('combobox', named('최근 진단 선택'));
  assert.equal(await rows.count(), 0);
  assert.equal(await picker.inputValue(), target.id);
  await picker.selectOption(entries[0].id);
  await detail.getByText(entries[0].id, { exact: true }).waitFor();
  await picker.selectOption(target.id);
  await detail.getByText(target.id, { exact: true }).waitFor();
  const fits = () => dialog.evaluate(node => node.scrollWidth <= node.clientWidth + 1 &&
    node.getBoundingClientRect().bottom <= window.innerHeight + 1);
  assert.ok(await fits());
  await shoot('narrow');
  await openPreview.click();
  const json = dialog.getByLabel('진단 JSON');
  await json.waitFor();
  assert.deepEqual(JSON.parse(await json.textContent()).entries, [target]);
  assert.ok(await fits());
  await shoot('preview-narrow');
  await page.keyboard.press('Escape');
  await openPreview.and(page.locator(':focus')).waitFor();
  await page.setViewportSize({ width: 1360, height: 920 });
  await scope.selectOption('all');
  await openPreview.click();
  const exact = await json.textContent();
  const parsed = JSON.parse(exact);
  assert.equal(parsed.format, 'stackport.diagnostics.v1');
  assert.deepEqual(parsed.entries, entries);
  sanitized(exact);
  const destination = path.join(root, '진단 기록.json');
  await dialog.getByLabel('새 JSON 파일 경로').fill(destination);
  assert.ok(await save.isDisabled());
  await dialog.getByLabel('저장할 내용을 확인했습니다').check();
  await save.click();
  await dialog.getByRole('status').filter({ hasText: 'JSON 파일로 저장했습니다' }).waitFor();
  assert.equal(fs.readFileSync(destination, 'utf8'), exact);
  await level.selectOption('off');
  await level.and(page.locator(':enabled')).waitFor();
  assert.equal((await invoke('diagnostic_journal')).level, 'off');
  await clear.click();
  await button(dialog, '취소').click();
  assert.equal(await rows.count(), entries.length);
  const { token } = await invoke('preview_diagnostic_report', { ids: [target.id] });
  await clear.click();
  await button(dialog, '모두 지우기').click();
  await dialog.getByRole('status').filter({ hasText: '진단 기록을 지웠습니다' }).waitFor();
  await level.and(page.locator(':focus')).waitFor();
  assert.equal(await rows.count(), 0);
  assert.ok(await clear.isDisabled());
  const stale = path.join(root, 'stale.json');
  await assert.rejects(invoke('save_diagnostic_report', { token, destination: stale }));
  assert.ok(!fs.existsSync(stale));
  assert.equal(fs.readFileSync(destination, 'utf8'), exact);
  await shoot('empty');
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'detached' });
}

async function verifyNetworkLink(page, invoke, anotherFailure) {
  const vacant = http.createServer().listen(0, host);
  await once(vacant, 'listening');
  const port = vacant.address().port;
  await new Promise(resolve => vacant.close(resolve));
  await button(page, '네트워크').click();
  const tools = page.getByRole('region', named('네트워크 도구'));
  await button(tools, '연결 진단').click();
  await tools.getByLabel('대상 호스트 또는 IP').fill(host);
  await tools.getByLabel('대상 포트').fill(String(port));
  const run = button(tools, '진단 실행');
  const link = button(tools, '진단 기록 보기');
  await run.click();
  await tools.getByRole('status', named('연결 진단 결과')).waitFor();
  assert.equal(await link.count(), 0);
  assert.deepEqual((await invoke('diagnostic_journal')).entries, []);
  await invoke('set_diagnostic_level', { level: 'errors' });
  await run.click();
  await link.waitFor();
  const journal = await invoke('diagnostic_journal');
  assert.equal(journal.entries.length, 1);
  const [network] = journal.entries;
  assert.equal(network.component, 'DNS·TCP');
  const reason = network.steps.at(-1).failure;
  assert.match(reason.code, /^TCP_/);
  // Selecting the diagnostic link must follow its original ID, even
  // when a newer event from another component has appeared in the meantime.
  await anotherFailure();
  assert.equal((await invoke('diagnostic_journal')).entries[0].component, 'SQLite');
  await link.click();
  const dialog = page.getByRole('dialog', named('진단 기록'));
  const detail = dialog.getByRole('region', named('진단 상세'));
  await detail.getByText(network.id, { exact: true }).waitFor();
  await detail.getByText(reason.code, { exact: true }).waitFor();
  sanitized(await dialog.innerText());
  await dialog.screenshot({ path: path.join(root, 'diagnostic-linked.png') });
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'detached' });
}

async function verifyNestedDatabaseExport(page, invoke, missing) {
  const { id: projectId } = await invoke('create_project', { name: '진단 내보내기 검증' });
  await page.reload();
  await page.getByLabel('프로젝트', { exact: true }).selectOption(projectId);
  await invoke('clear_diagnostic_journal');
  await chooseDatabase(page, 'SQLite');
  const draft = page.getByRole('dialog', named('SQLite 연결 추가'));
  const test = page.getByRole('dialog', named('SQLite 연결 테스트'));
  const dialog = page.getByRole('dialog', named('진단 기록'));
  const link = button(test, '진단 기록 보기');
  await draft.getByLabel('이름', { exact: true }).fill('privatejournal-draft');
  await draft.getByLabel('SQLite 파일 경로').fill(missing);
  await button(draft, '연결 테스트').click();
  await button(test, '테스트 실행').click();
  await test.getByText('DB_CONNECTION_FAILED', { exact: true }).waitFor();
  const { entries } = await invoke('diagnostic_journal');
  assert.equal(entries.length, 1);
  assert.equal(entries[0].component, 'SQLite');
  await test.screenshot({ path: path.join(root, 'diagnostic-sqlite.png') });
  await link.click();
  await dialog.getByRole('region', named('진단 상세')).getByText(entries[0].id, { exact: true }).waitFor();
  await button(dialog, 'JSON 미리보기').click();
  const exact = await dialog.getByLabel('진단 JSON').textContent();
  sanitized(exact);
  assert.deepEqual(JSON.parse(exact).entries, entries);
  const destination = path.join(root, 'sqlite-diagnostic.json');
  const field = dialog.getByLabel('새 JSON 파일 경로');
  await field.fill(destination);
  await dialog.getByLabel('저장할 내용을 확인했습니다').check();
  // The nested form's submit must not trigger the connection test or save the draft.
  await field.press('Enter');
  await dialog.getByRole('status').filter({ hasText: 'JSON 파일로 저장했습니다' }).waitFor();
  assert.equal(fs.readFileSync(destination, 'utf8'), exact);
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'detached' });
  await link.and(page.locator(':focus')).waitFor();
  await test.getByText(entries[0].id, { exact: true }).waitFor();
  await page.keyboard.press('Escape');
  await test.waitFor({ state: 'detached' });
  assert.equal(await draft.getByLabel('SQLite 파일 경로').inputValue(), missing);
  await button(draft, '취소').click();
  assert.deepEqual((await invoke('diagnostic_journal')).entries, entries);
  assert.deepEqual(await invoke('list_profiles', { projectId }), []);
  assert.ok(!fs.existsSync(missing));
}

async function verify(page, invoke) {
  const journal = () => invoke('diagnostic_journal');
  const setLevel = level => invoke('set_diagnostic_level', { level });
  const initial = await journal();
  assert.equal(initial.level, 'errors');
  assert.deepEqual(initial.entries, []);
  await assert.rejects(setLevel('debug'));
  const file = path.join(root, 'privatejournal-data.sqlite');
  const db = new DatabaseSync(file);
  try { db.exec('CREATE TABLE privatejournal_table (n INTEGER)'); }
  finally { db.close(); }
  const sqlite = path => invoke('test_database_connection', {
    target: { engine: 'sqlite', path, environment: 'DEV' }, confirmation: '',
  });
  checkReceipt(await sqlite(file), false, null, 'SQLite');
  const missing = file + '.missing';
  const failed = checkReceipt(await sqlite(missing), true, 'DB_CONNECTION_FAILED', 'SQLite');
  assert.equal((await setLevel('off')).entries.length, 1);
  checkReceipt(await sqlite(missing), false, 'DB_CONNECTION_FAILED', 'SQLite');
  assert.equal((await setLevel('errors')).entries.length, 1);
  const network = await checkNetwork(invoke, setLevel);
  const sftp = await checkSftp(invoke);
  const expected = [failed, ...network, ...sftp].reverse();
  const latest = await journal();
  sanitized(latest);
  assert.deepEqual(latest.entries.map(entry => entry.id), expected.map(entry => entry.id));
  assert.equal(new Set(expected.map(entry => entry.id)).size, expected.length);
  await verifyApprovals(invoke, latest.entries);
  await verifyUi(page, invoke, latest.entries);
  assert.deepEqual((await journal()).entries, []);
  await verifyNetworkLink(page, invoke, () => sqlite(missing));
  await verifyNestedDatabaseExport(page, invoke, missing);
  console.log('Windows diagnostic journal passed (SSH/SFTP, SQLite, TCP, trace, HTTP, error links, logging levels, safe previews and local export).');
}

runDatabaseWorkspace(verify).catch(error => { console.error(error); process.exitCode = 1; });
