// SP-UI-016. Exercise the real keyboard path in an isolated Windows WebView2 workspace.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require(process.env.STACKPORT_PLAYWRIGHT_PATH || 'playwright');
const root = process.env.STACKPORT_TEST_ROOT;
const data = process.env.STACKPORT_DATA_DIR;
const role = (scope, kind, name) => scope.getByRole(kind, { name, exact: true });
const button = (scope, name) => role(scope, 'button', name);

async function seed(invoke) {
  const { id: projectId } = await invoke('create_project', { name: '탐색기 키보드 검증' });
  await invoke('create_ssh_profile', { projectId, input: {
    name: '배송 서버', host: '127.0.0.1', port: 1, username: 'fixture', environment: 'DEV',
  } });
  const db = await invoke('create_postgres_profile', { projectId, input: {
    name: '매출 분석', host: '127.0.0.1', port: 2, database: 'stats', username: 'fixture', environment: 'DEV',
  } });
  const parent = await invoke('create_database_folder', { projectId, parentId: null, name: '보고서' });
  const child = await invoke('create_database_folder', { projectId, parentId: parent.id, name: '분기 집계' });
  await invoke('move_database_connection', { projectId, engine: 'postgres', profileId: db.id,
    previousFolderId: null, folderId: child.id });
  for (const name of ['배송 10', '배송 2']) {
    await invoke('create_schema_model', { projectId, document: {
      format: 1, kind: 'logical', name, entities: [], relationships: [],
    } });
  }
  return projectId;
}

async function verify(page, invoke) {
  const errors = [];
  const launches = [];
  page.on('pageerror', error => errors.push(String(error)));
  page.on('request', request => {
    const { hostname, pathname } = new URL(request.url());
    if (hostname === 'ipc.localhost' &&
        /^\/(?:open_\w*(?:terminal|sftp|postgres)|connect_postgres|inspect_ssh_host|test_ssh_connection|open_schema_model)/.test(pathname)) {
      launches.push(pathname);
    }
  });
  const projectId = await seed(invoke);
  await page.reload();
  await page.locator('#project-select').selectOption(projectId);
  const explorer = role(page, 'complementary', '작업 공간 탐색기');
  const search = role(explorer, 'searchbox', '탐색기 검색');
  const ssh = button(explorer, 'SSH 배송 서버 연결');
  const first = button(explorer, '데이터 모델 배송 2 열기');
  const last = button(explorer, '데이터 모델 배송 10 열기');
  const db = button(explorer, 'PostgreSQL 매출 분석 열기');
  const parent = button(explorer, '보고서 폴더');
  const child = button(explorer, '분기 집계 폴더');
  const group = button(explorer, '데이터베이스 연결 목록');
  const focusMode = button(page, '집중 모드');
  // Use the page keyboard throughout. Locator.press would move focus before sending the key.
  async function press(key, expected) {
    await page.keyboard.press(key);
    await expected.and(page.locator(':focus')).waitFor();
  }
  for (const element of [search, ssh, first, last, parent, child, db]) await element.waitFor();
  await button(page, '탐색기 접기').click();
  await explorer.waitFor({ state: 'hidden' });
  await press('Control+Shift+E', search);
  await button(page, '탐색기 접기').waitFor();
  await focusMode.click();
  await explorer.waitFor({ state: 'hidden' });
  assert.equal(await focusMode.getAttribute('aria-pressed'), 'true');
  await press('Control+Shift+E', search);
  assert.equal(await focusMode.getAttribute('aria-pressed'), 'false');

  // Results span SSH and project items. Skip stars, settings, duplicate, delete and refresh.
  await page.keyboard.insertText('배송');
  await db.waitFor({ state: 'hidden' });
  await press('ArrowDown', ssh);
  await press('ArrowUp', search);
  await press('ArrowDown', ssh);
  await press('ArrowDown', first);
  await press('ArrowDown', last);
  await press('ArrowUp', first);
  await press('End', last);
  await press('Home', ssh);
  await press('Escape', search);
  assert.equal(await search.inputValue(), '배송');
  await press('Escape', search);
  assert.equal(await search.inputValue(), '');
  await db.waitFor();
  assert.deepEqual(launches, []);
  assert.equal(await page.locator('dialog[open]').count(), 0);

  // Start on a visible group then navigate nested folders without reaching their action buttons.
  await group.focus();
  await press('ArrowRight', parent);
  await press('ArrowRight', child);
  await press('ArrowRight', db);
  await press('ArrowLeft', child);
  await press('ArrowLeft', child);
  await db.waitFor({ state: 'hidden' });
  assert.equal(await child.getAttribute('aria-expanded'), 'false');
  await press('ArrowLeft', parent);
  await press('ArrowLeft', parent);
  await child.waitFor({ state: 'hidden' });
  await press('ArrowRight', parent);
  await child.waitFor();
  assert.equal(await child.getAttribute('aria-expanded'), 'false');
  await press('ArrowRight', child);
  await press('ArrowRight', child);
  await db.waitFor();
  await press('ArrowDown', db);
  assert.deepEqual(launches, []);

  // Activating the last filtered result must open only that model.
  await press('Control+Shift+E', search);
  await page.keyboard.insertText('배송');
  await press('ArrowDown', ssh);
  await press('End', last);
  await explorer.screenshot({ path: path.join(root, 'explorer-keyboard.png') });
  await page.keyboard.press('Enter');
  const editor = role(page, 'region', '모델 문서 편집');
  await role(editor, 'heading', '배송 10').waitFor();
  assert.equal(await editor.getByLabel('모델 이름', { exact: true }).inputValue(), '배송 10');
  assert.equal(await page.locator('dialog[open]').count(), 0);
  assert.deepEqual(launches, ['/open_schema_model']);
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
    await button(page, '명령 팔레트').waitFor();
    const invoke = (name, args) => page.evaluate(({ name, args }) => window.__TAURI_INTERNALS__.invoke(name, args), { name, args });
    const workspace = fs.realpathSync.native((await invoke('get_runtime_info')).data_directory);
    assert.equal(path.relative(fs.realpathSync.native(data), workspace), '');
    const relative = path.relative(fs.realpathSync.native(root), workspace);
    assert.ok(relative && !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep));
    assert.deepEqual(await invoke('list_projects'), [], 'Start with a new isolated workspace');
    await verify(page, invoke);
    console.log('Explorer shortcut, focus mode, keyboard traversal, nested folders and single activation passed.');
  } finally { await browser.close(); }
}

run().catch(error => { console.error(error); process.exitCode = 1; });
