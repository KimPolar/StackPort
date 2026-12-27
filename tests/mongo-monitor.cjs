const assert = require('node:assert/strict');
const { execFileSync, spawn } = require('node:child_process');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');

const named = name => ({ name, exact: true });
const button = (parent, name) => parent.getByRole('button', named(name));
const privateData = /monitor-hidden-|\$where|sleep\(150\)|stackport-mongo-(?:catalog|monitor)-test/;

async function verifyMongoMonitor(page, invoke, { python, port, ca, replica, root, secret }) {
  const script = path.join(__dirname, 'mongo-monitor-fixture.py');
  const args = action => [script, String(port), ca, action];
  const options = { cwd: root, windowsHide: true, timeout: 55_000 };
  execFileSync(python, args('seed'), options);
  const project = await invoke('create_project', { name: '문서 모니터 검증' });
  const profile = (name, username, route = 'directConnection=true') => invoke('create_mongo_profile', {
    projectId: project.id, input: { name, username, auth_database: null, environment: 'PROD', tls: true,
      ca_path: ca, uri: 'mongodb://localhost:' + port + '/visible?authSource=admin&' + route },
  });
  const reader = await profile('조회 계정', 'catalog_reader');
  const monitor = await profile('운영 모니터', 'monitor_reader');
  const password = 'stackport-mongo-monitor-test';
  const open = (item, password) => invoke('open_mongo', {
    profileId: item.id, revision: item.revision, password, confirmation: 'PROD',
  });
  const activity = async (id, allUsers = false, database = 'visible') => {
    const result = await invoke('mongo_activity', { id, database, allUsers });
    assert.doesNotMatch(JSON.stringify(result), privateData);
    return result;
  };
  const cancel = (id, row, approval = row.op_id, confirmation = 'PROD') => invoke('cancel_mongo_operation', {
    id, token: row.cancel_token, approval, confirmation,
  });
  const children = [];
  function start(action) {
    const child = spawn(python, args(action), { ...options, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '', errors = '';
    child.stdout.on('data', data => { output += data; });
    child.stderr.on('data', data => { errors += data; });
    const done = new Promise(resolve => {
      child.on('error', error => { errors += String(error); });
      child.once('close', code => resolve({ code, output: output.trim(), errors }));
    });
    const running = { child, done, namespace: 'visible.' + action };
    children.push(running);
    return running;
  }
  async function finish(running, expected) {
    const { code, output, errors } = await running.done;
    assert.equal(code, 0, errors);
    assert.equal(output, expected);
  }
  async function find(id, running) {
    for (let attempt = 0; attempt < 50 && running.child.exitCode === null; attempt++) {
      const snapshot = await activity(id);
      assert.equal(snapshot.operations_error, null);
      const row = snapshot.operations.find(item => item.namespace === running.namespace);
      if (row) {
        assert.equal(row.operation, 'find');
        assert.match(row.op_id, /^\d+$/);
        if (replica) assert.equal(row.cancel_token, null);
        else assert.ok(row.cancel_token && row.cancel_token !== row.op_id);
        assert.ok(Number.isFinite(row.elapsed_ms) && row.elapsed_ms >= 0);
        return { snapshot, row };
      }
      await delay(100);
    }
    if (running.child.exitCode !== null) throw new Error((await running.done).errors);
    throw new Error('Missing active client read on ' + running.namespace);
  }

  await page.reload();
  await page.getByLabel('프로젝트', { exact: true }).selectOption(project.id);
  await button(page, 'MongoDB 운영 모니터 열기').click();
  const workspace = page.getByRole('region', named('MongoDB 작업 공간'));
  await button(workspace, 'MongoDB 연결').click();
  const login = page.getByRole('dialog', named('MongoDB 연결'));
  await login.getByLabel('MongoDB 암호').fill(password);
  await login.getByLabel('운영 환경 확인').fill('PROD');
  await button(login, '연결').click();
  await login.waitFor({ state: 'detached' });
  await button(workspace, 'records 컬렉션').click();
  const selected = workspace.getByRole('region', named('MongoDB 컬렉션 상세')).getByRole('heading', { name: /records/ });
  await selected.waitFor();
  const limited = (await open(reader, secret)).id;
  const observer = (await open(monitor, password)).id;
  try {
    const restricted = await activity(limited);
    assert.equal(restricted.connections, null);
    assert.match(restricted.connections_error, /권한/);
    assert.equal(restricted.profiler, null);
    assert.match(restricted.profiler_error, /권한/);
    assert.equal(restricted.operations_error, null);
    assert.match((await activity(limited, true)).operations_error, /권한/);
    const metrics = await activity(observer);
    assert.equal(metrics.connections_error, null);
    assert.ok(metrics.connections.current >= 3);
    assert.ok(metrics.connections.total_created >= metrics.connections.current);
    assert.equal(metrics.profiler_error, null);
    assert.equal(metrics.profiler.level, 0);
    assert.equal(metrics.profiler.truncated, true);
    assert.equal(metrics.profiler.entries.length, 50);
    assert.ok(metrics.profiler.entries.every(entry => entry.namespace === 'visible.monitor_query'
      && entry.operation === 'query' && entry.returned === 1 && entry.at_ms > 0));
    const noDatabase = await activity(observer, false, null);
    assert.equal(noDatabase.profiler, null);
    assert.equal(noDatabase.operations_error, null);
    assert.ok(noDatabase.connections.current >= 3);

    // A ping can succeed without credentials. Never label the server's
    // anonymous activity as belonging to the person opening this monitor.
    const anonymous = await profile('계정 없음', null, 'directConnection=true');
    const guest = await open(anonymous, '');
    try {
      const snapshot = await activity(guest.id);
      assert.match(snapshot.operations_error, /인증된 계정/);
      assert.deepEqual(snapshot.operations, []);
      assert.match((await activity(guest.id, true)).operations_error, /권한/);
    } finally { await invoke('close_mongo', { id: guest.id }); }

    if (replica) {
      // This fixture has no secondary. The monitoring queries must consistently
      // use the primary, even when collection browsing prefers a different node.
      const secondary = await profile('보조 노드 조회', 'monitor_reader', 'replicaSet=stackport_fixture&readPreference=secondary');
      const scoped = await open(secondary, password);
      try {
        const sample = await activity(scoped.id);
        assert.equal(sample.operations_error, null);
        assert.equal(sample.connections_error, null);
        assert.equal(sample.profiler_error, null);
        assert.equal(sample.profiler.entries.length, 50);
      } finally { await invoke('close_mongo', { id: scoped.id }); }
    }

    if (!replica) {
      const completed = start('monitor_finished');
      const { row } = await find(limited, completed);
      await finish(completed, 'completed');
      await assert.rejects(cancel(limited, row), /종료|변경|다시|찾을 수 없|완료/);
    }
    const own = start('monitor_query');
    const other = start('monitor_other');
    const { row: ownRow } = await find(observer, own);
    const { snapshot, row } = await find(limited, other);
    assert.ok(!snapshot.operations.some(item => item.namespace === own.namespace));
    assert.ok(!(await activity(observer)).operations.some(item => item.namespace === other.namespace));
    const all = await activity(observer, true);
    assert.equal(all.operations_error, null);
    for (const item of [ownRow, row]) {
      const found = all.operations.find(entry => entry.op_id === item.op_id);
      assert.equal(found?.namespace, item.namespace);
      assert.equal(found.cancel_token, null);
    }
    await assert.rejects(cancel(limited, { ...row, cancel_token: row.op_id }));
    if (!replica) {
      await assert.rejects(cancel(observer, row));
      await assert.rejects(cancel(limited, row, 'wrong'));
      await assert.rejects(cancel(limited, row));
      const next = await find(limited, other);
      await assert.rejects(cancel(limited, next.row, next.row.op_id, ''), /PROD/);
      await assert.rejects(cancel(limited, next.row));
      const stale = await find(limited, other);
      const newer = await find(limited, other);
      await assert.rejects(cancel(limited, stale.row));
      await invoke('discard_mongo_activity', { id: limited, snapshotId: newer.snapshot.snapshot_id });
      await assert.rejects(cancel(limited, newer.row));
    }

    await button(workspace, '서버 모니터').click();
    const dialog = page.getByRole('dialog', named('MongoDB 서버 모니터'));
    const table = dialog.getByRole('table', named('활성 명령 목록'));
    const target = table.getByRole('row').filter({ has: page.getByText(ownRow.op_id, { exact: true }) });
    await target.waitFor();
    assert.equal(await table.getByText(row.op_id, { exact: true }).count(), 0);
    const scope = dialog.getByRole('checkbox', named('모든 사용자'));
    await scope.check();
    await table.getByText(row.op_id, { exact: true }).waitFor();
    assert.equal(await button(table, '명령 취소').count(), 0);
    assert.doesNotMatch(await dialog.innerText(), privateData);
    await dialog.screenshot({ path: path.join(root, 'mongo-monitor.png') });
    await scope.uncheck();
    await table.getByText(row.op_id, { exact: true }).waitFor({ state: 'detached' });
    await dialog.getByRole('tab', named('활성 명령')).press('ArrowRight');
    const history = dialog.getByRole('table', named('프로파일러 기록'));
    await history.getByText(own.namespace, { exact: true }).first().waitFor();
    assert.doesNotMatch(await history.innerText(), privateData);
    await dialog.screenshot({ path: path.join(root, 'mongo-profiler.png') });
    await page.setViewportSize({ width: 530, height: 570 });
    await dialog.screenshot({ path: path.join(root, 'mongo-profiler-narrow.png') });
    assert.ok(await dialog.evaluate(element => element.scrollWidth <= element.clientWidth + 1));
    assert.equal(await dialog.locator('.mm-body').evaluate(element => element.scrollHeight <= element.clientHeight + 1), true);
    const scroll = dialog.getByRole('region', named('프로파일러 기록 스크롤'));
    await scroll.focus();
    await scroll.press('End');
    await history.getByRole('row').last().waitFor();
    await page.waitForFunction(() => {
      const grid = document.querySelector('.mongo-monitor [aria-label="프로파일러 기록 스크롤"]');
      return grid.scrollTop > 0 && grid.scrollTop + grid.clientHeight >= grid.scrollHeight - 2;
    });
    await page.setViewportSize({ width: 1360, height: 920 });
    await dialog.getByRole('tab', named('프로파일러')).press('ArrowLeft');
    await button(dialog, '새로 고침').click();
    await target.waitFor();
    const automatic = dialog.getByRole('checkbox', named('5초마다 새로 고침'));
    const stamp = dialog.locator('footer span').last();
    await stamp.filter({ hasText: /조회$/ }).waitFor();
    const beforeRefresh = await stamp.innerText();
    await automatic.check();
    await page.waitForFunction(previous => {
      const current = document.querySelector('.mongo-monitor footer span:last-child')?.textContent;
      return current && current.endsWith(' 조회') && current !== previous;
    }, beforeRefresh);
    await automatic.uncheck();
    await target.waitFor();
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.waitForFunction(() => document.documentElement.dataset.colorScheme === 'dark');
    await dialog.screenshot({ path: path.join(root, 'mongo-monitor-dark.png') });
    await page.emulateMedia({ colorScheme: 'light' });
    await page.waitForFunction(() => document.documentElement.dataset.colorScheme === 'light');
    if (replica) {
      assert.equal(await button(table, '명령 취소').count(), 0);
    } else {
      const fresh = await find(limited, other);
      const report = await cancel(limited, fresh.row);
      assert.equal(typeof report.ended, 'boolean');
      await assert.rejects(cancel(limited, fresh.row));
      await finish(other, 'interrupted');
      assert.ok(!(await activity(limited)).operations.some(entry => entry.op_id === row.op_id));
      await button(target, '명령 취소').click();
      const confirm = page.getByRole('dialog', named('MongoDB 명령 취소'));
      await button(confirm, '돌아가기').click();
      await confirm.waitFor({ state: 'detached' });
      assert.equal(own.child.exitCode, null);
      await button(target, '명령 취소').click();
      const submit = button(confirm, '취소 요청');
      assert.equal(await submit.isDisabled(), true);
      await confirm.getByLabel('명령 ID 확인').fill(ownRow.op_id);
      assert.equal(await submit.isDisabled(), true);
      await confirm.getByLabel('운영 환경 확인').fill('PROD');
      await confirm.screenshot({ path: path.join(root, 'mongo-cancel.png') });
      await submit.click();
      await confirm.waitFor({ state: 'detached' });
      await dialog.getByRole('status').filter({ hasText: /더 이상 활성 목록에 없습니다|취소를 요청했습니다/ }).waitFor();
      await finish(own, 'interrupted');
      await button(dialog, '새로 고침').click();
      await target.waitFor({ state: 'detached' });
      const { events } = await invoke('list_audit_events', { before: null });
      const audit = events.filter(event => event.operation === 'mongo.operation.cancel' && event.outcome === 'succeeded');
      assert.equal(audit.length, 2);
      assert.ok(audit.every(item => item.policy === 'mongo-own-read-cancel-prod-reviewed'));
      assert.ok(events.some(item => item.operation === 'mongo.operation.cancel' && item.outcome === 'failed'));
      assert.doesNotMatch(JSON.stringify(events), privateData);
    }
    await button(dialog, '닫기').last().click();
    await dialog.waitFor({ state: 'detached' });
    await selected.waitFor();
    await button(workspace, 'MongoDB 연결 끊기').click();
    await button(page, 'MongoDB 조회 계정 열기').click();
    await button(workspace, 'MongoDB 연결').click();
    await login.getByLabel('MongoDB 암호').fill(secret);
    await login.getByLabel('운영 환경 확인').fill('PROD');
    await button(login, '연결').click();
    await login.waitFor({ state: 'detached' });
    await button(workspace, '서버 모니터').click();
    await dialog.getByRole('region', named('연결 통계')).getByText(/권한/).waitFor();
    const panel = dialog.getByRole('tabpanel', named('활성 명령'));
    assert.equal(await panel.getByText(/권한/).count(), 0);
    await scope.check();
    await panel.getByText(/권한/).waitFor();
    await scope.uncheck();
    await dialog.getByRole('region', named('연결 통계')).getByText(/권한/).waitFor();
    await dialog.getByRole('tab', named('프로파일러')).click();
    await dialog.getByRole('tabpanel', named('프로파일러')).getByText(/권한/).waitFor();
    await dialog.screenshot({ path: path.join(root, 'mongo-restricted.png') });
    await dialog.press('Escape');
    await dialog.waitFor({ state: 'detached' });
    await button(workspace, 'MongoDB 연결 끊기').click();
    if (!replica) {
      await page.keyboard.press('Control+Shift+P');
      const palette = page.getByRole('dialog', named('명령 팔레트'));
      const search = palette.getByRole('combobox', named('명령 검색'));
      await search.fill('감사 기록 MongoDB 명령 취소 요청 완료 PROD');
      const matches = palette.getByRole('option', { name: /MongoDB 명령 취소 요청.*완료.*PROD/ });
      await matches.first().waitFor();
      assert.equal(await matches.count(), 2);
      await search.press('Enter');
      const selectedEvent = page.getByRole('region', named('작업 기록')).locator('li.audit-selected');
      await selectedEvent.getByText('MongoDB 명령 취소 요청', { exact: true }).waitFor();
    }
  } finally {
    for (const { child } of children) if (child.exitCode === null && child.signalCode === null) child.kill();
    await Promise.all(children.map(entry => entry.done));
    for (const id of [limited, observer]) await invoke('close_mongo', { id });
  }
  await assert.rejects(activity(observer), /연결이 닫혔습니다/);
}

module.exports = { verifyMongoMonitor };
