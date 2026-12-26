// A fresh, isolated Windows app, WebView2 profile and STACKPORT_TEST_ROOT are required.
const { chromium } = require(process.env.STACKPORT_PLAYWRIGHT_PATH || 'playwright');
const { DatabaseSync } = require('node:sqlite');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = process.env.STACKPORT_TEST_ROOT;
const role = (scope, kind, name) => scope.getByRole(kind, { name, exact: true });
const button = (scope, name) => role(scope, 'button', name);
const field = (scope, name) => scope.getByLabel(name, { exact: true });
const needle = '서울센터 A%_1';

function prepareFile() {
  const file = path.join(fs.mkdtempSync(path.join(root, 'value-search-')), '물류.sqlite');
  const db = new DatabaseSync(file);
  try {
    db.exec([
      'CREATE TABLE orders (id INTEGER PRIMARY KEY, destination TEXT, memo TEXT, payload BLOB);',
      'WITH RECURSIVE ids(id) AS (VALUES(1) UNION ALL SELECT id+1 FROM ids WHERE id<145)',
      'INSERT INTO orders SELECT id, CASE id',
      "WHEN 4 THEN '서울센터 ABC1' WHEN 139 THEN '서울센터 A%_1' WHEN 140 THEN '서울센터 a%_1'",
      "WHEN 141 THEN '서울센터 A%_12' ELSE '물류센터 ' || id END,",
      "CASE id WHEN 4 THEN CAST('binary-only' AS BLOB) WHEN 139 THEN",
      "  '{\"주소\":\"서울센터 A%_1\",\"배송\":{\"주소\":\"서울센터 A%_1\"}}' END,",
      "CAST('binary-only' AS BLOB) FROM ids;",
      'CREATE VIEW orders_view AS SELECT * FROM orders;',
      'CREATE TABLE delivery_notes (body TEXT);',
      "INSERT INTO delivery_notes VALUES ('서울센터 A%_1'), ('손님 O''Brien');",
      'CREATE TABLE "보관""기록" (위치 TEXT NOT NULL PRIMARY KEY, "주소%_상세" TEXT);',
      "INSERT INTO \"보관\"\"기록\" VALUES ('강동''14','서울 O''Brien %_');",
      'CREATE TABLE packages (id INTEGER PRIMARY KEY, tag TEXT);',
      'WITH RECURSIVE ids(id) AS (VALUES(1) UNION ALL SELECT id+1 FROM ids WHERE id<215)',
      "INSERT INTO packages SELECT id, '일반 소포' FROM ids;",
    ].join('\n'));
  } finally { db.close(); }
  return file;
}

async function checkNative(invoke, id) {
  const search = async (term, scope = {}, request) => invoke('search_sqlite_values', {
    id, request: request ?? await invoke('prepare_query'),
    input: { term, schema: null, table: '', column: '', case_sensitive: false, whole: false, ...scope },
  });
  const token = await invoke('prepare_query');
  assert.equal(await invoke('cancel_query', { token }), true);
  await assert.rejects(search(needle, {}, token), /중단|취소/);
  assert.equal(await invoke('cancel_query', { token }), false, 'Canceled request is still registered');
  await assert.rejects(search(''), /128/);
  await assert.rejects(search('가'.repeat(129)), /128/);
  await assert.rejects(search(needle, { table: 'a\0b' }), /범위|이름/);
  await assert.rejects(search(needle, { schema: 'temp' }), /main/);

  // Each cell is one hit, including repeated matches in nested JSON. The view,
  // BLOBs (even in a TEXT column) and SQL wildcard lookalikes must not leak in.
  const report = await search(needle);
  assert.equal(report.truncated, false);
  assert.equal(report.scanned_tables, 4);
  assert.deepEqual(report.hits.map(hit => hit.table + '.' + hit.column).sort(),
    ['delivery_notes.body', 'orders.destination', 'orders.destination', 'orders.destination', 'orders.memo']);
  assert.deepEqual(report.hits.find(hit => hit.table === 'delivery_notes').keys, []);
  assert.equal((await search('binary-only')).hits.length, 0);
  const scoped = await search(needle, { table: 'RDE', column: 'tina', case_sensitive: true, whole: true });
  assert.equal(scoped.hits.length, 1);
  assert.equal(scoped.hits[0].excerpt, needle);
  assert.deepEqual(scoped.hits[0].keys.map(key => [key.column, key.value]), [['id', '139']]);
  const quoted = await search("O'Brien %_", { table: '관"기', column: '%_' });
  assert.deepEqual(quoted.hits.map(hit => [hit.table, hit.column, hit.keys[0]?.value]),
    [['보관"기록', '주소%_상세', "강동'14"]]);
  const bounded = await search('일반 소포', { table: 'packages', column: 'tag' });
  assert.equal(bounded.hits.length, 200);
  assert.ok(bounded.truncated);
}

async function verify(page, invoke) {
  const desktop = { width: 1500, height: 940 };
  await page.setViewportSize(desktop);
  await page.emulateMedia({ colorScheme: 'light' });
  const project = await invoke('create_project', { name: '데이터 검색 검증' });
  const file = prepareFile();
  const profile = await invoke('create_sqlite_profile', {
    projectId: project.id, name: '물류', path: file, environment: 'DEV',
  });
  await checkNative(invoke, profile.id);
  await page.reload();
  await field(page, '프로젝트').selectOption(project.id);
  const explorer = role(page, 'complementary', '작업 공간 탐색기');
  const grid = page.locator('.database-results:visible');
  const trigger = button(page, '데이터 검색');
  const dialog = role(page, 'dialog', '데이터 검색');
  const term = field(dialog, '찾을 값');
  const table = field(dialog, '테이블 이름');
  const column = field(dialog, '열 이름');
  const submit = button(dialog, '검색');
  const rows = role(dialog, 'table', '일치하는 셀').locator('tbody tr');
  const missing = dialog.getByRole('status').filter({ hasText: '일치하는 셀이 없습니다' });
  async function capture(name) {
    await page.waitForFunction(() => document.fonts.status === 'loaded');
    assert.ok(await dialog.evaluate(el => {
      const bounds = el.getBoundingClientRect();
      return bounds.left >= -1 && bounds.top >= -1 && bounds.right <= innerWidth + 1
        && bounds.bottom <= innerHeight + 1 && el.scrollWidth <= el.clientWidth + 1;
    }), 'Search dialog is clipped at ' + name);
    await dialog.screenshot({ path: path.join(root, 'database-value-search-' + name + '.png') });
  }

  await button(explorer, '물류 DEV').click();
  await button(explorer, 'orders').click();
  await grid.getByText('100개 행', { exact: true }).waitFor();
  assert.equal(await grid.getByText(needle, { exact: true }).count(), 0);
  const header = page.locator('.sqlite-database-pane:visible .content-header');
  assert.ok(await header.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
  await header.screenshot({ path: path.join(root, 'database-value-search-tools.png') });
  await trigger.click();
  await term.fill('😀'.repeat(129));
  assert.ok(await submit.isDisabled());
  await dialog.getByRole('status').filter({ hasText: '128자' }).waitFor();
  await term.fill('😀'.repeat(128));
  assert.ok(await submit.isEnabled());
  assert.equal(await term.inputValue(), '😀'.repeat(128));
  await term.fill(needle);
  await submit.click();
  await rows.nth(4).waitFor();
  assert.equal(await rows.count(), 5);
  assert.equal(await rows.filter({ hasText: 'memo' }).locator('mark').count(), 2);
  assert.equal(await rows.filter({ hasText: 'orders_view' }).count(), 0);
  await button(rows, '테이블 열기').waitFor();
  const target = button(rows.filter({ hasText: 'memo' }), '행 열기');
  assert.deepEqual(await target.evaluate(el => el.getAttribute('aria-describedby').split(' ')
    .map(id => document.getElementById(id)?.textContent)), ['orders', 'memo', 'id = 139']);
  await capture('results');
  await page.setViewportSize({ width: 460, height: 570 });
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.waitForFunction(() => document.documentElement.dataset.colorScheme === 'dark');
  await capture('narrow-dark');
  assert.ok(await dialog.locator('footer').evaluate(el => el.clientHeight < 50), 'Short footer should fit on one line');
  await page.setViewportSize(desktop);

  await table.fill('rder');
  await column.fill('tina');
  await field(dialog, '셀 전체 일치').check();
  await field(dialog, '대소문자 구분').check();
  await term.fill('서울센터 A');
  await submit.click();
  await missing.waitFor();
  assert.equal(await rows.count(), 0);
  await term.fill(needle);
  await submit.click();
  await rows.first().waitFor();
  assert.equal(await rows.count(), 1);
  const cells = rows.locator('td');
  assert.match(await cells.nth(0).innerText(), /orders/);
  assert.equal(await cells.nth(1).innerText(), 'destination');
  assert.equal(await cells.nth(2).innerText(), needle);
  assert.match(await cells.nth(3).innerText(), /139/);
  await capture('scoped-dark');
  await button(rows, '행 열기').click();
  await dialog.waitFor({ state: 'hidden' });
  await grid.getByText('1개 행', { exact: true }).waitFor();
  const opened = grid.locator('.table-wrap tbody tr');
  assert.equal(await opened.count(), 1);
  await opened.getByText('139', { exact: true }).waitFor();
  await opened.getByText(needle, { exact: true }).waitFor();
  await grid.screenshot({ path: path.join(root, 'database-value-search-opened.png') });

  // A result without a primary key may open its table, but never claim to isolate a row.
  await trigger.click();
  await term.fill("O'Brien");
  await table.fill('delivery_notes');
  await column.fill('body');
  await field(dialog, '셀 전체 일치').uncheck();
  await submit.click();
  const note = rows.filter({ hasText: "O'Brien" });
  await button(note, '테이블 열기').click();
  await dialog.waitFor({ state: 'hidden' });
  await grid.getByText('2개 행', { exact: true }).waitFor();
  await grid.getByText("손님 O'Brien", { exact: true }).waitFor();

  // A compact fixture with 2 million distinct cell locations keeps the real
  // scan active for cancellation without taking a lock or using a mock.
  const db = new DatabaseSync(file);
  try {
    db.exec("CREATE TABLE oversized (payload TEXT, sibling TEXT); INSERT INTO oversized VALUES (printf('%01048577d',0),'정상 셀')");
    db.exec('CREATE TABLE cancel_scan AS WITH RECURSIVE ids(i) AS ' +
      '(VALUES(1) UNION ALL SELECT i+1 FROM ids WHERE i<250000) ' +
      'SELECT 0 a, 1 b, 0 c, 1 d, 0 e, 1 f, 0 g, 1 h FROM ids');
  } finally { db.close(); }
  await trigger.click();
  await term.fill('정상 셀');
  await table.fill('oversized');
  await submit.click();
  await dialog.locator('.data-search-warning').filter({ hasText: '텍스트 셀 1개 제외' }).waitFor();
  await rows.getByText('정상 셀', { exact: true }).waitFor();
  await term.fill('결과가 없는 검색');
  await table.fill('cancel_scan');
  await column.fill('');
  await submit.click();
  await button(dialog, '검색 중단').click();
  await dialog.getByRole('status').filter({ hasText: '검색을 중단했습니다' }).waitFor();
  await table.fill('delivery_notes');
  await term.fill("손님 O'Brien");
  await submit.click();
  await button(note, '테이블 열기').waitFor();
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden' });
}

async function main() {
  assert.equal(process.platform, 'win32');
  assert.ok(root && /^[a-z]:[\\/]/i.test(root) && path.resolve(root) !== path.parse(root).root);
  assert.ok(/^http:\/\/127\.0\.0\.1:\d+$/.test(process.env.STACKPORT_CDP_URL));
  const browser = await chromium.connectOverCDP(process.env.STACKPORT_CDP_URL);
  try {
    const [page] = browser.contexts().flatMap(context => context.pages());
    page.setDefaultTimeout(15000);
    const errors = [];
    page.on('pageerror', error => errors.push(String(error)));
    await button(page, '명령 팔레트').waitFor();
    const invoke = (command, args) => page.evaluate(({ command, args }) => window.__TAURI_INTERNALS__.invoke(command, args), { command, args });
    const runtime = await invoke('get_runtime_info');
    const data = path.relative(fs.realpathSync.native(root), fs.realpathSync.native(runtime.data_directory));
    assert.ok(data && !path.isAbsolute(data) && data !== '..' && !data.startsWith('..' + path.sep));
    try { await verify(page, invoke); }
    catch (error) {
      await page.screenshot({ path: path.join(root, 'database-value-search-failure.png') }).catch(() => {});
      throw error;
    }
    assert.deepEqual(errors, []);
    console.log('SQLite value search, literal scope, canceled and bounded scans, row and table navigation passed.');
  } finally { await browser.close(); }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
