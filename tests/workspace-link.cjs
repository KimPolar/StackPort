// SP-UI-018, SP-CN-006. Run against a fresh, isolated Windows WebView2 app.
const assert = require('node:assert/strict');
const { createHash, randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { chromium } = require(process.env.STACKPORT_PLAYWRIGHT_PATH || 'playwright');
const root = process.env.STACKPORT_TEST_ROOT;
const desktop = { width: 1450, height: 930 };
const role = (scope, kind, name) => scope.getByRole(kind, { name, exact: true });
const button = (scope, name) => role(scope, 'button', name);
const dialog = (page, name) => role(page, 'dialog', name);
const privateText = /fixture-private|SELECT|\.sqlite|dashboard-secret/i;

async function seed(invoke) {
  const home = await invoke('create_project', { name: '개발 도구' });
  const other = await invoke('create_project', { name: '물류 운영 분석' });
  const projectId = other.id;
  const file = path.join(fs.mkdtempSync(path.join(root, 'link-')), 'fixture-private.sqlite');
  const db = new DatabaseSync(file);
  try {
    db.exec("CREATE TABLE shipments(center TEXT, units INTEGER);" +
      "INSERT INTO shipments VALUES ('dashboard-secret', 91)");
  } finally { db.close(); }
  const profile = await invoke('create_sqlite_profile', { projectId, name: '물류 집계', path: file, environment: 'DEV' });
  const template = { name: '월말 출고 집계', folder: '정산', favorite: false, dialect: 'sqlite',
    sql: "SELECT 'fixture-private' AS memo, SUM(units) FROM shipments" };
  const saveSql = write => invoke('save_sql_template', { projectId, write });
  const query = await saveSql({ kind: 'create', template });
  await saveSql({ kind: 'create', template: { ...template, name: '기본 조회', favorite: true, sql: 'SELECT 1' } });
  const columns = ['center', 'units'].map(name =>
    createHash('sha256').update(JSON.stringify(['stackport.bi.column.v1', name])).digest('hex'));
  const saveBoard = (name, title) => invoke('save_dashboard', { projectId, input: {
    id: null, revision: null, name, source: { kind: 'sqlite_object', profile_id: profile.id, object: 'shipments' },
    layout: { columns, filter_columns: [], charts: [{ kind: 'bar', title, color: '#117555', labels: true, unit: '개',
      dimension: 0, measure: 1, rollup: 'sum', sort: 'desc', limit: 8 }] },
  } });
  const chart = '물류센터별 출고 수량';
  const board = await saveBoard('수도권 물류센터 월간 출고 실적과 정산 대상 수량', chart);
  // Keep the linked dashboard and query out of the default selection.
  const newest = await saveBoard('기본 대시보드', '전체 수량');
  assert.equal((await invoke('list_dashboards', { projectId }))[0].id, newest.id);
  return { home, other, profile, board, chart, query, template, saveSql };
}

async function verify(page, invoke) {
  const errors = [];
  page.on('pageerror', error => errors.push(String(error)));
  const { home, other, profile, board, chart, query, template, saveSql } = await seed(invoke);
  await page.reload();
  const project = page.locator('#project-select');
  await project.selectOption(home.id);
  const palette = dialog(page, '명령 팔레트');
  const search = role(palette, 'combobox', '명령 검색');
  const links = dialog(page, '작업 공간 링크');
  const review = role(links, 'region', '열기 전 확인');
  const alert = links.getByRole('alert');
  const approve = button(links, '열기');
  const prefix = 'stackport://open/';
  const target = prefix + other.id;
  const dashboardLink = target + '/dashboard/' + board.id;
  const queryLink = target + '/query/' + query.id;
  const executions = [];
  page.on('request', request => {
    const { hostname, pathname } = new URL(request.url());
    if (hostname === 'ipc.localhost' &&
        /^\/(?:prepare_query|read_dashboard_dataset|read_sqlite_dataset|run_query|run_object_query|execute_sqlite_sql_file)$/.test(pathname)) {
      executions.push(pathname);
    }
  });

  async function openDialog() {
    await page.keyboard.press('Control+Shift+P');
    await search.fill('작업 공간 링크');
    await palette.getByRole('option', { name: /작업 공간 링크/ }).click();
    await links.waitFor();
  }
  async function paste(uri) {
    await openDialog();
    await button(links, '링크 열기').click();
    await links.getByLabel('StackPort 링크', { exact: true }).fill(uri);
    await button(links, '대상 확인').click();
  }
  async function dismiss() {
    await button(links, '취소').click();
    await links.waitFor({ state: 'detached' });
    assert.equal(await project.inputValue(), home.id);
  }
  async function checkTarget(uri, name) {
    await paste(uri);
    await review.waitFor();
    const text = await review.innerText();
    assert.ok(text.includes(other.name) && text.includes(name), text);
    assert.doesNotMatch(text, privateText);
    assert.equal(await project.inputValue(), home.id);
    assert.equal(await approve.isEnabled(), true);
  }
  async function capture(name) {
    for (const element of [links, review]) {
      assert.ok(await element.evaluate(node => node.scrollWidth <= node.clientWidth + 1),
        'The link confirmation must fit the available width');
    }
    await links.screenshot({ path: path.join(root, 'link-review-' + name + '.png') });
  }

  assert.deepEqual(await invoke('parse_workspace_link', { input: dashboardLink }),
    { projectId: other.id, kind: 'dashboard', targetId: board.id });
  for (const uri of [dashboardLink + '?sql=fixture-private', target + '/unknown/' + board.id,
    prefix + randomUUID(), target + '/dashboard/' + randomUUID(), prefix + home.id + '/dashboard/' + board.id,
    prefix + home.id + '/query/' + query.id]) {
    await paste(uri);
    await alert.waitFor();
    const error = await alert.innerText();
    assert.ok(error.trim() && !error.includes(uri));
    assert.doesNotMatch(error, privateText);
    assert.ok(!error.includes(other.name) && !error.includes(board.name) && !error.includes(query.name));
    assert.equal(await review.count(), 0);
    assert.ok(!(await approve.isVisible()) || !(await approve.isEnabled()));
    await dismiss();
  }
  // Quick connect uses the same native parser and review step as startup.
  await page.keyboard.press('Control+Shift+q');
  const quick = dialog(page, '빠른 연결');
  const address = quick.getByLabel('연결 주소', { exact: true });
  await address.fill(dashboardLink + '?sql=fixture-private');
  await address.press('Enter');
  await quick.getByRole('alert').waitFor();
  assert.doesNotMatch(await quick.getByRole('alert').innerText(), privateText);
  assert.equal(await links.count(), 0);
  await address.fill('ssh://dev@server.example.com');
  await button(quick, 'SSH 연결 준비').waitFor();
  await address.fill(dashboardLink);
  await button(quick, '대상 확인').click();
  await review.waitFor();
  assert.ok((await review.innerText()).includes(board.name));
  assert.equal(await quick.count(), 0);
  await dismiss();

  await checkTarget(dashboardLink, board.name);
  await capture('desktop');
  await page.setViewportSize({ width: 440, height: 650 });
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.waitForSelector('html[data-color-scheme="dark"]');
  await capture('narrow-dark');
  await dismiss();
  assert.equal(await dialog(page, '저장한 대시보드').count(), 0);
  await page.setViewportSize(desktop);
  await page.emulateMedia({ colorScheme: 'light' });
  await page.waitForSelector('html[data-color-scheme="light"]');

  // A newer version at the same ID must not inherit approval from stale metadata.
  await checkTarget(queryLink, query.name);
  const edited = { ...template, sql: template.sql + ' WHERE units > 0' };
  const changed = await saveSql({ kind: 'update', id: query.id, revision: query.revision, template: edited });
  assert.equal(changed.revision, query.revision + 1);
  await approve.click();
  await alert.waitFor();
  assert.doesNotMatch(await alert.innerText(), privateText);
  assert.ok(!(await approve.isVisible()) || !(await approve.isEnabled()));
  assert.equal(await dialog(page, 'SQL 템플릿').count(), 0);
  await dismiss();

  await checkTarget(dashboardLink, board.name);
  await approve.click();
  const library = dialog(page, '저장한 대시보드');
  const preview = role(library, 'region', '대시보드 미리보기');
  await preview.getByText(chart, { exact: true }).waitFor();
  assert.equal(await project.inputValue(), other.id);
  assert.equal(await button(library, board.name).getAttribute('aria-pressed'), 'true');
  assert.doesNotMatch(await preview.innerText(), privateText);
  assert.equal(await dialog(page, '대시보드 원본 확인').count(), 0);
  assert.equal(await dialog(page, '결과 대시보드').count(), 0);
  await button(library, '닫기').click();
  await library.waitFor({ state: 'detached' });

  await project.selectOption(home.id);
  await checkTarget(queryLink, query.name);
  await approve.click();
  const templates = dialog(page, 'SQL 템플릿');
  const sql = templates.getByLabel('저장된 템플릿 SQL', { exact: true });
  await sql.waitFor();
  assert.equal(await project.inputValue(), other.id);
  assert.equal(await sql.textContent(), edited.sql);
  assert.equal(await templates.locator('button[aria-pressed=true] strong').innerText(), query.name);
  await button(templates, '닫기').click();
  await templates.waitFor({ state: 'detached' });

  // Verify the generated value directly without replacing a user's clipboard.
  await openDialog();
  const kind = role(links, 'combobox', '종류');
  const item = role(links, 'combobox', '대상');
  const uri = links.getByLabel('StackPort 링크', { exact: true });
  for (const [type, label, expected] of [
    ['프로젝트', other.name, target],
    ['대시보드', board.name, dashboardLink],
    ['SQL 템플릿', query.name, queryLink],
    ['데이터베이스 연결', profile.name + ' · SQLite · DEV', target + '/database/' + profile.id],
  ]) {
    await kind.selectOption({ label: type });
    await item.selectOption({ label });
    assert.equal(await uri.inputValue(), expected);
    assert.equal(await uri.isEditable(), false);
    assert.equal(await button(links, '링크 복사').isEnabled(), true);
  }
  await button(links, '닫기').click();
  await links.waitFor({ state: 'detached' });
  assert.equal(await project.inputValue(), other.id);
  // Simulate additions in a second window without refreshing this one's lists.
  const file = path.join(root, 'added.sqlite');
  const db = new DatabaseSync(file);
  try { db.exec('CREATE TABLE new_inventory(quantity INTEGER)'); } finally { db.close(); }
  const added = await invoke('create_sqlite_profile', { projectId: other.id, name: '추가 창고', path: file, environment: 'DEV' });
  await paste(target + '/database/' + added.id);
  await approve.click();
  await button(role(page, 'complementary', '작업 공간 탐색기'), 'new_inventory').waitFor();
  const recent = await invoke('create_project', { name: '새로 만든 프로젝트' });
  await paste(prefix + recent.id);
  await approve.click();
  await page.waitForFunction(id => document.querySelector('#project-select')?.value === id, recent.id);
  assert.equal(await project.locator('option:checked').innerText(), recent.name);
  assert.deepEqual(executions, [], 'Link previews must not trigger a query');
  assert.deepEqual(errors, []);
}

async function run() {
  assert.match(process.env.STACKPORT_CDP_URL, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.ok(root && path.isAbsolute(root) && root !== path.parse(root).root);
  const browser = await chromium.connectOverCDP(process.env.STACKPORT_CDP_URL);
  const [page] = browser.contexts()[0].pages();
  try {
    page.setDefaultTimeout(12000);
    await page.setViewportSize(desktop);
    await page.emulateMedia({ colorScheme: 'light' });
    await button(page, '명령 팔레트').waitFor();
    const invoke = (name, args) => page.evaluate(({ name, args }) => window.__TAURI_INTERNALS__.invoke(name, args), { name, args });
    const info = await invoke('get_runtime_info');
    const rel = path.relative(fs.realpathSync.native(root), fs.realpathSync.native(info.data_directory));
    assert.ok(rel && !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep));
    assert.deepEqual(await invoke('list_projects'), [], 'Start with a new isolated workspace');
    await verify(page, invoke);
    console.log('Workspace links validated, cancelled, rechecked and opened the selected dashboard and SQL template.');
  } finally { await browser.close(); }
}

run().catch(error => { console.error(error); process.exitCode = 1; });
