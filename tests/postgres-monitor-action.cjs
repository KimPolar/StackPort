const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { createInterface } = require('node:readline');
const { setTimeout: delay } = require('node:timers/promises');

const named = name => ({ name, exact: true });
const button = (parent, name) => parent.getByRole('button', named(name));

function externalClient({ root, bin, fixture }, username, password) {
  const python = process.env.STACKPORT_TEST_PYTHON;
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^PG/i.test(name)));
  const child = spawn(python || 'py.exe', [
    ...(python ? [] : ['-3']), '-u', path.join(__dirname, 'postgres-monitor-client.py'), bin,
  ], {
    cwd: root, windowsHide: true, timeout: 120_000, stdio: 'pipe',
    env: { ...env, PGHOST: 'localhost', PGHOSTADDR: '127.0.0.1', PGPORT: String(fixture.port),
      PGUSER: username, PGPASSWORD: password, PGDATABASE: 'postgres', PGCONNECT_TIMEOUT: '5',
      PGSSLMODE: 'verify-full', PGSSLROOTCERT: fixture.ca, PGAPPNAME: 'fixture-external-' + username },
  });
  const replies = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let errors = '';
  child.stderr.on('data', bytes => { errors += String(bytes); });
  child.stdin.on('error', error => { errors += String(error); });
  child.on('error', error => { errors += String(error); });
  const closed = new Promise(resolve => child.once('close', resolve));
  async function reply() {
    let timer;
    try {
      const result = await Promise.race([
        replies.next(),
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Timed out waiting for the external backend. ' + errors)), 12_000); }),
      ]);
      assert.equal(result.done, false, errors || 'External backend exited early.');
      return result.value;
    } finally { clearTimeout(timer); }
  }
  return {
    send(name) { child.stdin.write(name + '\n'); }, reply,
    async finish() {
      child.stdin.end();
      assert.equal(await closed, 0, errors);
    },
    async stop() {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await closed;
    },
  };
}

async function verifyPostgresMonitorActions(page, invoke, settings) {
  const { fixture, password, otherPassword, root } = settings;
  const project = await invoke('create_project', { name: '서버 모니터 명령 제어 검증' });
  const profile = await invoke('create_postgres_profile', { projectId: project.id, input: {
    name: '명령 검증', host: 'localhost', port: fixture.port, database: 'postgres',
    username: 'fixture_reader', environment: 'PROD', ca_path: fixture.ca,
  } });
  const ids = new Set();
  const track = async opening => {
    const { id } = await opening;
    ids.add(id);
    return id;
  };
  const open = () => track(invoke('open_postgres', { profile, password, confirmation: 'PROD', tunnelId: null, gridEdit: false }));
  const monitor = (id, allowControl) => track(invoke('open_postgres_monitor', { id, password, confirmation: 'PROD', allowControl }));
  const close = async id => { await invoke('close_postgres', { id }); ids.delete(id); };
  const read = id => invoke('postgres_server_activity', { id, input: { filter: 'all', slow_seconds: 1, page: 0 } });
  const signal = (id, row, action, changes) => invoke('postgres_monitor_action', {
    id, action, token: row[action + '_token'], approval: String(row.pid), confirmation: 'PROD', ...changes,
  });
  const admin = (name, sql) => {
    const file = path.join(root, name + '.sql');
    fs.writeFileSync(file, sql, { flag: 'wx' });
    fixture.runScript(file);
  };
  const client = externalClient(settings, 'fixture_reader', password);
  const other = externalClient(settings, 'fixture_unrelated', otherPassword);
  try {
    const pid = Number(await client.reply());
    const unrelated = Number(await other.reply());
    assert.ok(pid > 0 && unrelated > 0 && pid !== unrelated);
    async function sample(id, predicate) {
      for (let attempt = 0; attempt < 60; attempt++) {
        const row = (await read(id)).sessions.find(row => row.pid === pid);
        if (predicate(row)) return row;
        await delay(60);
      }
      throw new Error('PostgreSQL target did not reach the expected state.');
    }
    const sleeping = id => sample(id, row => row?.state === 'active' && row.wait_event === 'PgSleep');
    const idle = id => sample(id, row => row?.state === 'idle');
    const workspace = await open();
    const control = await monitor(workspace, true);
    const observer = await monitor(await open(), false);
    const otherControl = await monitor(await open(), true);
    const count = async () => {
      const data = await invoke('execute_postgres_sql', {
        id: workspace, request: randomUUID(), scope: { kind: 'document' },
        source: 'SELECT count(*) FROM report.write_probe WHERE id = 71491',
      });
      return Number(data.rows[0][0].value);
    };
    assert.equal(await count(), 0);
    // The default observer must not need access to the role catalog for controls.
    admin('restrict-roles', 'REVOKE SELECT ON pg_catalog.pg_roles FROM PUBLIC;');
    try {
      assert.equal((await idle(observer)).terminate_token, null);
    } finally {
      admin('enable-roles', 'GRANT SELECT ON pg_catalog.pg_roles TO PUBLIC;');
    }
    const snapshot = await read(control);
    const outsiders = snapshot.sessions.filter(item => item.pid === unrelated || item.application.startsWith('StackPort'));
    assert.ok(outsiders.some(item => item.pid === unrelated && item.state === null && item.query === null));
    assert.ok(outsiders.some(item => item.application === 'StackPort'));
    for (const entry of outsiders) {
      assert.equal(entry.cancel_token, null);
      assert.equal(entry.terminate_token, null);
    }

    client.send('short');
    const previous = await sleeping(control);
    assert.match(previous.query, /private_monitor_sql/);
    assert.ok(previous.cancel_token && previous.terminate_token);
    assert.equal(await client.reply(), 'completed');
    // No refresh on the control connection. A new command with the same
    // PID, SQL text, and login must not inherit authorization from the first.
    client.send('long');
    const observed = await sleeping(observer);
    assert.equal(observed.query, previous.query);
    assert.equal(observed.cancel_token, null);
    assert.equal(observed.terminate_token, null);
    await assert.rejects(signal(control, previous, 'cancel'));
    assert.equal((await sleeping(observer)).pid, pid);

    const first = await sleeping(control);
    const fresh = await sleeping(control);
    await assert.rejects(signal(control, first, 'cancel'));
    await assert.rejects(signal(control, fresh, 'cancel', { token: String(pid) }));
    await assert.rejects(signal(workspace, fresh, 'cancel'));
    await assert.rejects(signal(observer, fresh, 'cancel'));
    const otherTarget = await sleeping(otherControl);
    assert.ok(otherTarget.cancel_token && otherTarget.cancel_token !== fresh.cancel_token);
    await assert.rejects(signal(otherControl, fresh, 'cancel'));
    await assert.rejects(signal(control, fresh, 'terminate', { token: fresh.cancel_token }));
    for (const [action, changes] of [['cancel', { approval: String(pid + 1) }], ['terminate', { confirmation: '' }]]) {
      const row = await sleeping(control);
      await assert.rejects(signal(control, row, action, changes));
      await assert.rejects(signal(control, row, action));
    }

    // Change privileges on the disposable loopback cluster only.
    const beforeRevoke = await sleeping(control);
    admin('revoke-cancel', 'REVOKE EXECUTE ON FUNCTION pg_catalog.pg_cancel_backend(integer) FROM PUBLIC;');
    try {
      await assert.rejects(signal(control, beforeRevoke, 'cancel'));
      const restricted = await sleeping(control);
      assert.equal(restricted.cancel_token, null);
      assert.ok(restricted.terminate_token);
    } finally {
      admin('restore-cancel', 'GRANT EXECUTE ON FUNCTION pg_catalog.pg_cancel_backend(integer) TO PUBLIC;');
    }
    const actionable = await sleeping(control);
    assert.ok(actionable.cancel_token);
    const cancelled = await signal(control, actionable, 'cancel');
    assert.equal(cancelled.audit_warning, false);
    assert.equal(typeof cancelled.ended, 'boolean');
    await assert.rejects(signal(control, actionable, 'cancel'));
    assert.equal(await client.reply(), 'cancelled');
    const survivor = await idle(control);
    assert.equal(survivor.cancel_token, null);
    assert.ok(survivor.terminate_token);
    await close(control);
    await assert.rejects(signal(control, survivor, 'terminate'));
    await other.finish();

    await verifyMonitorUi(page, { project, password, root, client, pid, count, observer, sleeping, sample });
    await client.finish();
    assert.equal(await count(), 0);
    const { events } = await invoke('list_audit_events', { before: null });
    const actions = events.filter(event => event.operation.startsWith('postgres.monitor.'));
    const successes = actions.filter(event => event.outcome === 'succeeded');
    assert.equal(successes.filter(event => event.operation === 'postgres.monitor.cancel').length, 2);
    assert.equal(successes.filter(event => event.operation === 'postgres.monitor.terminate').length, 1);
    assert.ok(successes.every(event => event.environment === 'PROD'));
    assert.ok(actions.some(event => event.outcome === 'failed'));
    assert.doesNotMatch(JSON.stringify(actions), /private_monitor_sql|fixture-reader-password|fixture-external-/);
  } finally {
    await Promise.all([client.stop(), other.stop()]);
    for (const id of [...ids].reverse()) await close(id);
  }
}

async function verifyMonitorUi(page, { project, password, root, client, pid, count, observer, sleeping, sample }) {
  await page.reload();
  await page.getByLabel('프로젝트', { exact: true }).selectOption(project.id);
  await button(page, 'PostgreSQL 명령 검증 열기').click();
  await button(page, 'PostgreSQL 연결').click();
  async function login(dialog) {
    await dialog.getByLabel('PostgreSQL 암호').fill(password);
    await dialog.getByLabel('운영 환경 확인').fill('PROD');
    await button(dialog, '연결').click();
    await dialog.waitFor({ state: 'detached' });
  }
  await login(page.getByRole('dialog', named('PostgreSQL 연결')));
  await page.getByText(/TLS 연결됨 · PostgreSQL/).waitFor();
  await button(page, '서버 모니터').click();
  const pane = page.getByRole('region', named('PostgreSQL 서버 모니터'));
  const activity = pane.getByRole('table', named('PostgreSQL 세션 활동'));
  const target = activity.getByRole('row').filter({ has: page.getByRole('rowheader', named(String(pid))) });
  async function connect(allowControl) {
    await button(pane, '모니터 연결').click();
    const dialog = page.getByRole('dialog', named('PostgreSQL 모니터 연결'));
    const allow = dialog.getByRole('checkbox', named('명령 제어 허용'));
    assert.equal(await allow.isChecked(), false);
    if (allowControl) await allow.check();
    await login(dialog);
    await target.getByText('실행 중', { exact: true }).waitFor();
  }
  async function review(action, request, screenshot) {
    await button(target, action).click();
    const dialog = page.getByRole('dialog', named('PostgreSQL ' + action));
    if (action === '세션 종료') {
      await dialog.getByText(/롤백/).waitFor();
      await page.setViewportSize({ width: 490, height: 550 });
    }
    const details = dialog.getByRole('region', named('제어 대상'));
    await details.getByText(String(pid), { exact: true }).waitFor();
    await details.getByText('fixture_reader', { exact: true }).waitFor();
    await details.getByText('fixture-external-fixture_reader', { exact: true }).waitFor();
    const approval = dialog.getByLabel('PID 확인', { exact: true });
    const submit = button(dialog, request);
    assert.equal(await submit.isDisabled(), true);
    await approval.fill(String(pid + 1));
    await dialog.getByLabel('운영 환경 확인').fill('PROD');
    assert.equal(await submit.isDisabled(), true);
    await dialog.getByLabel('운영 환경 확인').fill('');
    await approval.fill(String(pid));
    assert.equal(await submit.isDisabled(), true);
    await dialog.getByLabel('운영 환경 확인').fill('PROD');
    assert.equal(await submit.isEnabled(), true);
    await dialog.screenshot({ path: path.join(root, screenshot) });
    assert.ok(await dialog.evaluate(element => element.scrollWidth <= element.clientWidth + 1));
    await submit.click();
    await dialog.waitFor({ state: 'detached' });
    await pane.getByRole('status').filter({ hasText: 'PID ' + pid + ' · ' + action }).and(page.locator(':focus')).waitFor();
  }

  client.send('long');
  await sleeping(observer);
  await connect(false);
  assert.equal(await button(activity, '쿼리 취소').count(), 0);
  assert.equal(await button(activity, '세션 종료').count(), 0);
  await button(pane, '모니터 연결 끊기').click();
  await connect(true);
  await pane.locator('.monitor-totals').screenshot({ path: path.join(root, 'postgres-monitor-totals.png') });
  await activity.screenshot({ path: path.join(root, 'postgres-monitor-actions.png') });
  const automatic = pane.getByLabel('5초마다 새로 고침');
  const captured = await pane.locator('.postgres-monitor-sample').textContent();
  await automatic.check();
  await button(target, '쿼리 취소').click();
  const cancel = page.getByRole('dialog', named('PostgreSQL 쿼리 취소'));
  await cancel.waitFor();
  await delay(5300);
  assert.equal(await page.locator('.postgres-monitor-sample').textContent(), captured);
  await button(cancel, '돌아가기').click();
  await cancel.waitFor({ state: 'detached' });
  await button(target, '쿼리 취소').and(page.locator(':focus')).waitFor();
  await automatic.uncheck();
  await sleeping(observer);
  await review('쿼리 취소', '취소 요청', 'postgres-monitor-cancel.png');
  assert.equal(await client.reply(), 'cancelled');

  client.send('transaction');
  assert.equal(await client.reply(), 'transaction');
  const pending = await sample(observer, item => item?.state === 'idle in transaction');
  assert.equal(pending.query, null);
  assert.equal(await count(), 0);
  await button(pane, '새로 고침').click();
  await target.getByText('트랜잭션 대기', { exact: true }).waitFor();
  assert.equal(await button(target, '쿼리 취소').count(), 0);
  await review('세션 종료', '종료 요청', 'postgres-monitor-terminate-narrow.png');
  await page.setViewportSize({ width: 1360, height: 920 });
  await sample(observer, item => !item);
  client.send('disconnected');
  assert.equal(await client.reply(), 'disconnected');
  await button(pane, '새로 고침').click();
  await target.waitFor({ state: 'detached' });
  await button(pane, '모니터 연결 끊기').click();
  await button(page, 'PostgreSQL 연결 끊기').click();
}

module.exports = { verifyPostgresMonitorActions };
