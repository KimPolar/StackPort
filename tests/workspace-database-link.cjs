// SP-UI-018, SP-CN-006. Fresh Windows WebView2 workspace, no database servers required.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require(process.env.STACKPORT_PLAYWRIGHT_PATH || 'playwright');

const root = process.env.STACKPORT_TEST_ROOT;
const data = process.env.STACKPORT_DATA_DIR;
const role = (scope, kind, name) => scope.getByRole(kind, { name, exact: true });
const button = (scope, name) => role(scope, 'button', name);
const privatePath = /fixture-private|\.pem\b/i;
const link = (project, profile) => 'stackport://open/' + project.id + '/database/' + profile.id;

async function seed(invoke) {
  const home = await invoke('create_project', { name: '개발 도구' });
  const target = await invoke('create_project', { name: '유통 운영' });
  const server = { host: '127.0.0.1', username: 'analyst', ca_path: null };
  const definitions = [
    ['postgres', 'PostgreSQL', { ...server, name: '월별 출고 집계', environment: 'PROD', port: 5432, database: 'logistics',
      ca_path: path.join(root, 'fixture-private-ca.pem') }],
    // Identical names and environments must remain distinguishable by engine.
    ['mysql', 'MySQL', { ...server, name: '온라인 주문', environment: 'STAGING', port: 3306, database: 'orders', tls: true,
      client_certificate_path: path.join(root, 'fixture-private-cert.pem'), client_key_path: path.join(root, 'fixture-private-key.pem') }],
    ['mongo', 'MongoDB', { name: '온라인 주문', environment: 'STAGING', uri: 'mongodb://127.0.0.1:27017/orders',
      username: null, auth_database: null, tls: false, ca_path: null }],
    ['redis', 'Redis', { ...server, name: '재고 캐시', environment: 'DEV', port: 6379, database: 3, tls: false }],
    ['sql_server', 'SQL Server', { ...server, name: '정산', environment: 'DEV', port: 1433, database: 'payments',
      authentication: 'sql_login', encryption: 'required' }],
    ['oracle', 'Oracle', { ...server, name: '입고 이력', environment: 'PROD', port: 2484, service: 'supply',
      target: 'service_name', transport: 'tcps' }],
    ['snowflake', 'Snowflake', { name: '판매 추이', environment: 'DEV', host: 'fixture-account', database: 'SALES',
      auth: 'pat', role: null, warehouse: null }],
  ];
  const profiles = [];
  for (const [key, engine, input] of definitions) {
    const profile = await invoke('create_' + key + '_profile', { projectId: target.id, input });
    profiles.push({ ...profile, engine });
  }
  return { home, target, profiles };
}

async function verify(page, invoke) {
  const { home, target, profiles } = await seed(invoke);
  const errors = [];
  const connections = [];
  let observedParser = false;
  page.on('pageerror', error => errors.push(String(error)));
  page.on('request', request => {
    const { hostname, pathname } = new URL(request.url());
    if (hostname !== 'ipc.localhost') return;
    if (pathname === '/parse_workspace_link') observedParser = true;
    if (/^\/(?:open_(?:postgres|mysql|mongo|redis|sql_server|oracle|snowflake)|\w+_credential_status)$/.test(pathname)) {
      connections.push(pathname);
    }
  });
  await page.reload();
  const project = page.locator('#project-select');
  await project.selectOption(home.id);
  const palette = role(page, 'dialog', '명령 팔레트');
  const links = role(page, 'dialog', '작업 공간 링크');
  const field = links.getByLabel('StackPort 링크', { exact: true });
  const review = role(links, 'region', '열기 전 확인');
  const approve = button(links, '열기');
  const tabs = role(page, 'tablist', '데이터베이스 연결 탭');

  async function show() {
    await page.keyboard.press('Control+Shift+P');
    await role(palette, 'combobox', '명령 검색').fill('작업 공간 링크');
    await palette.getByRole('option', { name: /작업 공간 링크/ }).click();
    await links.waitFor();
  }
  async function paste(uri) {
    await show();
    await button(links, '링크 열기').click();
    await field.fill(uri);
    await button(links, '대상 확인').click();
  }
  async function inspect(profile) {
    const previous = await project.inputValue();
    await paste(link(target, profile));
    await review.waitFor();
    const text = await review.innerText();
    for (const value of [target.name, profile.settings.name, profile.settings.environment, profile.engine]) {
      assert.ok(text.includes(value), 'Missing ' + value + ' in ' + text);
    }
    assert.doesNotMatch(text, privatePath);
    assert.equal(await project.inputValue(), previous);
    assert.equal(await approve.isEnabled(), true);
    assert.deepEqual(connections, []);
  }
  async function cancel() {
    await button(links, '취소').click();
    await links.waitFor({ state: 'detached' });
    assert.equal(await project.inputValue(), home.id);
    assert.equal(await tabs.count(), 0);
  }

  const pg = profiles[0];
  await paste(link(home, pg));
  await links.getByRole('alert').waitFor();
  assert.ok(observedParser, 'The IPC observer must see link parsing before checking for missing login requests');
  assert.equal(await review.count(), 0);
  assert.ok(!(await links.innerText()).includes(pg.settings.name));
  await cancel();

  await inspect(pg);
  await links.screenshot({ path: path.join(root, 'database-link-review.png') });
  await cancel();
  await inspect(pg);
  // Changing only a non-displayed TLS setting must invalidate the reviewed revision.
  const edited = await invoke('update_postgres_profile', {
    id: pg.id, revision: pg.revision, input: { ...pg.settings, ca_path: path.join(root, 'fixture-private-new.pem') },
  });
  assert.equal(edited.revision, pg.revision + 1);
  await approve.click();
  await links.getByRole('alert').waitFor();
  assert.equal(await review.count(), 0);
  assert.doesNotMatch(await links.innerText(), privatePath);
  await cancel();
  profiles[0] = { ...edited, engine: pg.engine };

  for (const [index, profile] of profiles.entries()) {
    await inspect(profile);
    await approve.click();
    await links.waitFor({ state: 'detached' });
    const panel = role(page, 'tabpanel', profile.settings.name);
    await panel.waitFor();
    assert.equal(await project.inputValue(), target.id);
    assert.equal(await panel.getAttribute('id'), 'database-connection-panel-' + profile.id);
    const selected = tabs.getByRole('tab', { selected: true });
    await selected.locator('[data-connection-status="idle"]').waitFor();
    assert.equal(await selected.getAttribute('aria-controls'), await panel.getAttribute('id'));
    assert.equal(await tabs.getByRole('tab').count(), index + 1);
    assert.equal(await page.locator('dialog[open]').count(), 0, 'Login must require a separate action');
    assert.deepEqual(connections, []);
  }

  // Inspect generated values directly so the user's clipboard stays untouched.
  await show();
  await role(links, 'combobox', '종류').selectOption({ label: '데이터베이스 연결' });
  const choices = role(links, 'combobox', '대상');
  await button(links, '링크 복사').and(links.locator(':enabled')).waitFor();
  const labels = await choices.locator('option').allTextContents();
  assert.equal(labels.length, profiles.length);
  for (const profile of profiles) {
    const matches = labels.filter(label => [profile.settings.name, profile.settings.environment, profile.engine]
      .every(value => label.includes(value)));
    assert.equal(matches.length, 1, profile.engine + ' option is ambiguous or missing');
    await choices.selectOption({ label: matches[0] });
    assert.equal(await field.inputValue(), link(target, profile));
    assert.equal(await field.isEditable(), false);
    assert.doesNotMatch(await links.innerText(), privatePath);
  }
  await button(links, '닫기').click();
  await links.waitFor({ state: 'detached' });

  const activePanelId = 'database-connection-panel-' + profiles.at(-1).id;
  const manager = role(page, 'dialog', 'DB 탭 관리');
  async function createFromTab(profile, keyboard = false) {
    const tab = tabs.locator('[role="tab"][aria-controls="database-connection-panel-' + profile.id + '"]');
    assert.equal(await tab.getAttribute('aria-selected'), 'false');
    if (keyboard) await tab.press('Shift+F10');
    else await tab.click({ button: 'right' });
    await button(manager, '연결 링크 만들기').click();
    await manager.waitFor({ state: 'detached' });
    await links.waitFor();
  }
  async function cancelWithoutSwitching() {
    await button(links, '취소').click();
    await links.waitFor({ state: 'detached' });
    assert.equal(await tabs.getByRole('tab', { selected: true }).getAttribute('aria-controls'), activePanelId);
    assert.equal(await tabs.getByRole('tab').count(), profiles.length);
    assert.equal(await page.locator('dialog[open]').count(), 0);
    assert.deepEqual(connections, []);
  }

  // The inactive MongoDB tab shares a name with MySQL. Keep Snowflake active.
  const mongo = profiles.find(profile => profile.engine === 'MongoDB');
  await createFromTab(mongo);
  await button(links, '링크 복사').and(links.locator(':enabled')).waitFor();
  assert.equal(await role(links, 'combobox', '종류').locator('option:checked').innerText(), '데이터베이스 연결');
  const selectedLabel = await choices.locator('option:checked').innerText();
  assert.ok(selectedLabel.includes(mongo.settings.name) && selectedLabel.includes(mongo.engine), selectedLabel);
  assert.equal(await field.inputValue(), link(target, mongo));
  assert.equal(await field.isEditable(), false);
  await cancelWithoutSwitching();

  // An external edit now predates review, but the inactive PostgreSQL tab is still on the old revision.
  const updated = await invoke('update_postgres_profile', {
    id: edited.id, revision: edited.revision, input: { ...edited.settings, database: 'logistics_next' },
  });
  assert.equal(updated.revision, edited.revision + 1);
  await inspect({ ...updated, engine: pg.engine });
  assert.ok((await review.innerText()).includes(updated.settings.database));
  await approve.click();
  await links.getByRole('alert').waitFor();
  assert.match(await links.getByRole('alert').innerText(), /기존 탭/);
  assert.equal(await review.count(), 0);
  await cancelWithoutSwitching();

  await createFromTab(pg, true);
  await links.getByRole('alert').waitFor();
  assert.doesNotMatch(await links.innerText(), privatePath);
  assert.equal(await button(links, '링크 복사').and(links.locator(':enabled')).count(), 0);
  assert.ok(!(await field.count()) || !(await field.inputValue()), 'A stale tab must not offer any other link');
  const fallback = (await choices.locator('option:checked').allTextContents()).join(' ');
  assert.ok(!profiles.some(profile => fallback.includes(profile.settings.name)), 'No fallback to a saved profile');
  await cancelWithoutSwitching();
  assert.deepEqual(connections, []);
  assert.deepEqual(errors, []);
}

async function run() {
  assert.match(process.env.STACKPORT_CDP_URL, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.ok(root && path.isAbsolute(root) && root !== path.parse(root).root);
  assert.ok(data && path.isAbsolute(data));
  const browser = await chromium.connectOverCDP(process.env.STACKPORT_CDP_URL);
  const [page] = browser.contexts()[0].pages();
  try {
    page.setDefaultTimeout(12000);
    await page.setViewportSize({ width: 1450, height: 930 });
    await page.emulateMedia({ colorScheme: 'light' });
    await button(page, '명령 팔레트').waitFor();
    const invoke = (name, args) => page.evaluate(({ name, args }) => window.__TAURI_INTERNALS__.invoke(name, args), { name, args });
    const info = await invoke('get_runtime_info');
    const workspace = fs.realpathSync.native(info.data_directory);
    assert.equal(path.relative(fs.realpathSync.native(data), workspace), '');
    const relative = path.relative(fs.realpathSync.native(root), workspace);
    assert.ok(relative && !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep));
    assert.deepEqual(await invoke('list_projects'), [], 'Start with a new isolated workspace');
    await verify(page, invoke);
    console.log('Seven database link types, same-name targets, changed TLS settings and idle tabs passed.');
  } finally { await browser.close(); }
}

run().catch(error => { console.error(error); process.exitCode = 1; });
