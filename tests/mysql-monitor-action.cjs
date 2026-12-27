const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const path = require('node:path');

const named = name => ({ name, exact: true });
const button = (parent, name) => parent.getByRole('button', named(name));

async function until(sample, reason, timeout = 11000) {
  const end = Date.now() + timeout;
  do {
    const value = await sample();
    if (value) return value;
    await delay(70);
  } while (Date.now() < end);
  throw new Error(reason);
}

function externalReader({ maria, server, client, root, secret }, user) {
  const child = spawn(client, ['--no-defaults', '--protocol=TCP', '-h', 'localhost', '-P', String(server.port), '-u', user,
    '--ssl-ca=' + server.ca, maria ? '--ssl-verify-server-cert' : '--ssl-mode=VERIFY_IDENTITY',
    '--batch', '--force', '--skip-column-names', '--skip-reconnect', '--unbuffered', '--database=visible_db'],
  { cwd: root, windowsHide: true, timeout: 120000, env: { ...process.env, MYSQL_PWD: secret } });
  const closed = once(child, 'close');
  let output = '', errors = '';
  child.stdout.on('data', data => { output += data; });
  child.stderr.on('data', data => { errors += data; });
  child.stdin.on('error', () => {});
  function send(sql) {
    assert.equal(child.exitCode, null, errors);
    child.stdin.write(sql + ';\n');
  }
  send('SELECT CONNECTION_ID()');
  return {
    send,
    id: () => until(() => {
      assert.equal(child.exitCode, null, errors);
      return output.match(/^(\d+)\r?\n/)?.[1];
    }, 'The TLS reader did not return a connection ID'),
    completed: count => until(() => {
      assert.equal(child.exitCode, null, errors);
      return (output.match(/^0\t1\r?$/gm) || []).length === count;
    }, 'The client must receive a successful result for each repeated statement'),
    async resumed(id, interruption) {
      send('SELECT CONNECTION_ID(), ' + interruption);
      await until(() => output.includes(id + '\t' + interruption), 'The same server connection should survive KILL QUERY');
      await until(() => (errors.match(/ERROR 1317/g) || []).length === interruption,
        'Expected a server interruption from the long-running predicate. ' + JSON.stringify({ output, errors }), 1500);
    },
    async close() {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await closed;
    },
  };
}

async function verifyMysqlMonitorActions(page, workspace, invoke, fixture) {
  const { admin, engine, root, profile, secret, maria, connectWorkspace } = fixture;
  const base = await invoke('open_mysql', { profileId: profile.id, revision: profile.revision, password: secret, confirmation: 'PROD' });
  const id = base.id;
  const connect = allowControl => invoke('open_mysql_monitor', { id, allowControl });
  const read = (monitorId, include = true) => invoke('mysql_server_activity', {
    id, monitorId, input: { filter: 'all', page: 0, slow_seconds: 1, include_sql: include },
  });
  const cancel = (monitorId, row, fields) => invoke('mysql_monitor_action', {
    id, monitorId, token: row.cancel_token, approval: row.id, confirmation: 'PROD', ...fields,
  });
  const reader = externalReader(fixture, 'catalog_reader');
  const other = externalReader(fixture, 'monitor_reader');
  try {
    const own = await reader.id(), different = await other.id();
    assert.notEqual(own, different);
    const info = thread => admin('SELECT COALESCE(INFO,\'\') FROM information_schema.PROCESSLIST WHERE ID=' + thread).trim();
    const current = (thread, marker) => until(() => info(thread).includes(marker), 'Missing test statement ' + marker);
    const find = snapshot => snapshot.sessions.find(item => item.id === own);
    const capability = maria ? 'mariadb_query' : 'mysql_thread';
    const review = async monitorId => {
      const snapshot = await read(monitorId);
      assert.equal(snapshot.cancellation, capability);
      const row = find(snapshot);
      assert.ok(row?.cancel_token, 'No cancellation token for the active SELECT on ' + engine);
      assert.match(row.sql, /private_monitor_target/);
      assert.equal(snapshot.sessions.find(item => item.id === different)?.cancel_token, null);
      return row;
    };

    other.send('SELECT SLEEP(90), 2 AS private_monitor_other');
    await current(different, 'private_monitor_other');
    // The same connection runs the same SQL twice. A prior approval must
    // fail after the first execution ends, even without refreshing its monitor.
    const repeated = 'SELECT SLEEP(4), 1 AS private_monitor_target';
    const plain = await connect(false);
    assert.equal((await read(plain)).cancellation, 'disabled');
    let monitor = await connect(true);
    if (!maria) {
      assert.equal((await read(monitor)).cancellation, 'restricted');
      admin("GRANT SELECT ON performance_schema.threads TO 'catalog_reader'@'%';" +
        "GRANT SELECT ON performance_schema.events_statements_current TO 'catalog_reader'@'%';");
    }
    admin("GRANT PROCESS ON *.* TO 'catalog_reader'@'%';");
    monitor = await connect(true);
    reader.send(repeated);
    await current(own, 'private_monitor_target');
    const hidden = await read(monitor, false);
    assert.equal(hidden.cancellation, 'hidden');
    assert.ok(hidden.sessions.every(item => item.sql === null && item.cancel_token === null));
    const previous = await review(monitor);
    // A missing INFO sample alone does not establish that the client has
    // received a complete response and moved to its next command.
    await reader.completed(1);
    await until(() => !info(own), 'The short query should complete on its own');
    reader.send(repeated);
    await current(own, 'private_monitor_target');
    await assert.rejects(cancel(monitor, previous));
    assert.ok(info(own).includes('private_monitor_target'));
    await reader.completed(2);
    await until(() => !info(own), 'A repeated statement should still finish normally');

    // A constant SLEEP can return 1 instead of error 1317 on MySQL. Keep
    // the server in a real table scan so cancellation stops row processing.
    const long = 'SELECT number AS private_monitor_target FROM sample_limit WHERE SLEEP(1 + number / 100) = 0';
    reader.send(long);
    await current(own, 'private_monitor_target');
    const first = await review(monitor);
    const next = await review(monitor);
    await assert.rejects(cancel(monitor, first));
    await assert.rejects(cancel(monitor, next, { token: own }));
    await assert.rejects(cancel(monitor, next, { approval: different }));
    await assert.rejects(cancel(monitor, next));
    const noProd = await review(monitor);
    await assert.rejects(cancel(monitor, noProd, { confirmation: '' }), /PROD/);
    await assert.rejects(cancel(monitor, noProd));
    const superseded = await review(monitor);
    const old = monitor;
    monitor = await connect(true);
    await assert.rejects(cancel(monitor, superseded));
    await assert.rejects(cancel(old, superseded));
    if (!maria) {
      const revoked = await review(monitor);
      admin("REVOKE SELECT ON performance_schema.events_statements_current FROM 'catalog_reader'@'%';");
      try {
        await assert.rejects(cancel(monitor, revoked));
        assert.equal((await read(monitor)).cancellation, 'restricted');
        assert.ok(info(own).includes('private_monitor_target'));
      } finally {
        admin("GRANT SELECT ON performance_schema.events_statements_current TO 'catalog_reader'@'%';");
      }
    }
    const live = await review(monitor);
    const report = await cancel(monitor, live);
    assert.equal(report.audit_warning, false);
    assert.equal(report.ended, true);
    await assert.rejects(cancel(monitor, live));
    await reader.resumed(own, 1);
    assert.ok(info(different).includes('private_monitor_other'));
    await invoke('close_mysql_monitor', { id, monitorId: monitor });

    reader.send(long);
    await current(own, 'private_monitor_target');
    await connectWorkspace();
    const toggle = button(workspace, '서버 모니터');
    await toggle.click();
    const pane = workspace.getByRole('region', named('MySQL 서버 모니터'));
    const choice = pane.getByRole('checkbox', named('명령 제어 허용'));
    assert.equal(await choice.isChecked(), false);
    await choice.check();
    await button(pane, '모니터 연결').click();
    const table = pane.getByRole('table', named('MySQL 세션 활동'));
    const target = thread => table.getByRole('row').filter({ has: page.getByText(thread, { exact: true }) });
    const row = target(own);
    await row.waitFor();
    assert.equal(await button(row, '쿼리 취소').count(), 0);
    await pane.getByLabel('실행 SQL 가져오기').check();
    await button(row, '쿼리 취소').waitFor();
    assert.equal(await button(target(different), '쿼리 취소').count(), 0);
    const totals = pane.locator('.monitor-totals');
    const columns = () => totals.evaluate(element => getComputedStyle(element).gridTemplateColumns.split(' ').length);
    const viewport = await page.evaluate(() => ({ width: innerWidth, height: innerHeight }));
    await page.setViewportSize({ width: 1440, height: 900 });
    assert.doesNotMatch(await pane.getByText(/서버 시간대.*조회/).textContent(), /[?\uFFFD]/);
    assert.equal(await columns(), 6);
    await pane.screenshot({ path: path.join(root, engine + '-actions.png') });
    await page.setViewportSize({ width: 880, height: 730 });
    assert.ok([2, 3].includes(await columns()));
    assert.ok(await totals.evaluate(element => element.scrollWidth <= element.clientWidth + 1));
    await totals.screenshot({ path: path.join(root, engine + '-totals-narrow.png') });
    await page.setViewportSize(viewport);
    const dialog = page.getByRole('dialog', named(engine + ' 쿼리 취소'));
    await button(row, '쿼리 취소').click();
    await button(dialog, '돌아가기').click();
    await dialog.waitFor({ state: 'detached' });
    await button(row, '쿼리 취소').and(page.locator(':focus')).waitFor();
    assert.ok(info(own).includes('private_monitor_target'));
    await button(row, '쿼리 취소').click();
    const submit = button(dialog, '취소 요청');
    await dialog.getByLabel('연결 ID 확인', { exact: true }).fill(own);
    assert.ok(await submit.isDisabled());
    await dialog.getByLabel('운영 환경 확인', { exact: true }).fill('PROD');
    assert.ok(await submit.isEnabled());
    await dialog.screenshot({ path: path.join(root, engine + '-cancel.png') });
    await submit.click();
    await dialog.waitFor({ state: 'detached' });
    await pane.getByRole('status').filter({ hasText: /쿼리 취소/ }).and(page.locator(':focus')).waitFor();
    await reader.resumed(own, 2);
    assert.ok(info(different).includes('private_monitor_other'));
    const { events } = await invoke('list_audit_events', { before: null });
    const audit = events.filter(event => event.operation === 'mysql.monitor.cancel');
    assert.equal(audit.filter(event => event.outcome === 'succeeded').length, 2);
    assert.ok(audit.some(event => event.outcome === 'failed'));
    assert.doesNotMatch(JSON.stringify(events), /private_monitor_|SLEEP\(|stackport-mysql-catalog-test/);
    await toggle.click();
    await button(workspace, 'MySQL 연결 끊기').click();
  } finally {
    await Promise.all([reader.close(), other.close()]);
    await invoke('close_mysql', { id });
  }
}

module.exports = { verifyMysqlMonitorActions };
