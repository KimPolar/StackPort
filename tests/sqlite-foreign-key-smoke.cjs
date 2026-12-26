// Run only against a fresh isolated Windows app and WebView2 profile.
const { chromium } = require(process.env.STACKPORT_PLAYWRIGHT_PATH || 'playwright');
const { DatabaseSync } = require('node:sqlite');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = process.env.STACKPORT_TEST_ROOT;
const role = (scope, kind, name) => scope.getByRole(kind, { name, exact: true });
const button = (scope, name) => role(scope, 'button', name);
const field = (scope, name) => ['변경할 열', '편집할 행', '새 값의 형식'].includes(name)
  ? role(scope, 'combobox', name) : scope.getByLabel(name, { exact: true });
const needle = "한글%_O'Brien";
const exactId = 9007199254740993n;
const privateValue = 'private-canary';
const original = [[1n, '서울', 1n, '17,000원'], [2n, '서울', 2n, '24,000원']];
const updated = [[1n, '제주', exactId, '17,000원'], original[1]];

function prepareFile() {
  const file = path.join(fs.mkdtempSync(path.join(root, 'fk-')), '주문.sqlite');
  const db = new DatabaseSync(file);
  try {
    db.exec([
      'PRAGMA foreign_keys = ON;',
      'CREATE TABLE company(tenant TEXT, id INTEGER, password TEXT, name TEXT, code TEXT, city TEXT,',
      '  PRIMARY KEY(tenant, id)) WITHOUT ROWID;',
      'WITH RECURSIVE ids(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM ids WHERE i<35)',
      "INSERT INTO company SELECT '서울', i, 'private-canary',",
      "  CASE i WHEN 2 THEN '한글XYO''Brien' ELSE printf('거래처 %02d', i) END,",
      "  printf('A-%03d', i), CASE i % 3 WHEN 0 THEN '마포구' WHEN 1 THEN '성동구' ELSE '강서구' END FROM ids;",
      "INSERT INTO company VALUES ('인천', 501, 'private-canary', '바다물산', 'B-501', '연수구');",
      'CREATE TABLE orders(id INTEGER PRIMARY KEY, tenant TEXT, customer_id INTEGER, amount TEXT NOT NULL,',
      '  FOREIGN KEY (tenant, customer_id) REFERENCES company(tenant, id));',
      "INSERT INTO orders VALUES (1, '서울', 1, '17,000원'), (2, '서울', 2, '24,000원');",
      'CREATE TABLE districts(code TEXT PRIMARY KEY, title TEXT);',
      'CREATE TABLE depots(code TEXT PRIMARY KEY, title TEXT);',
      "INSERT INTO districts VALUES ('a','서울 강서구'),('b','서울 강동구');",
      "INSERT INTO depots VALUES ('a','서부 창고'),('b','동부 창고');",
      'CREATE TABLE shipping(id INTEGER PRIMARY KEY, area TEXT REFERENCES districts(code) REFERENCES depots(code));',
      "INSERT INTO shipping VALUES (1,'a');",
    ].join('\n'));
    db.prepare('INSERT INTO company VALUES (?, ?, ?, ?, ?, ?)').run('제주', exactId, privateValue, needle, 'J-001', '제주시');
  } finally { db.close(); }
  return file;
}

function orders(file) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const stmt = db.prepare('SELECT id, tenant, customer_id, amount FROM orders ORDER BY id');
    stmt.setReadBigInts(true);
    return stmt.all().map(row => [row.id, row.tenant, row.customer_id, row.amount]);
  } finally { db.close(); }
}

async function checkNative(invoke, id) {
  const source = { id, table: 'orders' };
  const [fk] = await invoke('sqlite_foreign_keys', source);
  assert.deepEqual(fk.columns, ['tenant', 'customer_id']);
  assert.deepEqual(fk.target_columns, ['tenant', 'id']);
  const read = (reference, request) => invoke('sqlite_foreign_key_page', {
    ...source, request, input: { reference, term: needle, page: 0 },
  });
  const token = await invoke('prepare_query');
  assert.equal(await invoke('cancel_query', { token }), true);
  await assert.rejects(read(fk, token), /중단|취소/);
  await assert.rejects(read({ ...fk, target_columns: ['tenant', 'password'] }, await invoke('prepare_query')));
  const result = await read(fk, await invoke('prepare_query'));
  assert.deepEqual(result.labels, ['name', 'code', 'city']);
  assert.equal(result.rows.length, 1);
  assert.deepEqual(result.rows[0].values, [{ kind: 'text', value: '제주' }, { kind: 'integer', value: String(exactId) }]);
  assert.ok(!JSON.stringify(result).includes(privateValue));
}

async function verify(page, invoke) {
  const desktop = { width: 1500, height: 940 };
  await page.setViewportSize(desktop);
  await page.emulateMedia({ colorScheme: 'light' });
  const file = prepareFile();
  const project = await invoke('create_project', { name: '참조 행 검증' });
  const profile = await invoke('create_sqlite_profile', {
    projectId: project.id, name: '주문 관리', path: file, environment: 'PROD',
  });
  await checkNative(invoke, profile.id);
  await page.reload();
  await field(page, '프로젝트').selectOption(project.id);
  const explorer = role(page, 'complementary', '작업 공간 탐색기');
  await button(explorer, '주문 관리 PROD').click();
  await button(explorer, 'orders').click();
  const grid = page.locator('.database-results:visible .table-wrap table');
  await grid.getByText('17,000원', { exact: true }).waitFor();
  const edit = role(page, 'dialog', 'SQLite 행 편집');
  const picker = role(page, 'dialog', '참조 행 선택');
  const term = field(picker, '참조 행 검색');
  const rows = role(picker, 'table', '참조 행 목록').locator('tbody tr');
  const next = button(picker, '다음 참조 행 페이지');
  const previous = button(picker, '이전 참조 행 페이지');

  async function openPicker(editor, column) {
    await button(editor, column + ' 참조 행 선택').click();
    await rows.nth(29).waitFor();
    assert.equal(await rows.count(), 30);
    assert.ok(await term.evaluate(el => el === document.activeElement));
    assert.ok(await previous.isDisabled());
    assert.ok(await next.isEnabled());
    assert.doesNotMatch(await picker.innerText(), /private-canary|password/);
  }
  async function choose(name) {
    await term.fill(name);
    await term.press('Enter');
    const match = rows.filter({ hasText: name });
    await match.waitFor();
    assert.equal(await rows.count(), 1);
    await button(match, '선택').click();
    await picker.waitFor({ state: 'hidden' });
  }
  async function capture(name) {
    await page.waitForFunction(() => document.fonts.status === 'loaded');
    assert.ok(await picker.evaluate(el => {
      const rect = el.getBoundingClientRect();
      return rect.left >= -1 && rect.top >= -1 && rect.right <= innerWidth + 1
        && rect.bottom <= innerHeight + 1 && el.scrollWidth <= el.clientWidth + 1;
    }), 'Picker clipped at ' + name);
    await picker.screenshot({ path: path.join(root, 'fk-' + name + '.png') });
  }
  async function checkDraft(editor, tenant, id) {
    for (const [column, kind, value] of [['tenant', 'text', tenant], ['customer_id', 'integer', String(id)]]) {
      await field(editor, '변경할 열').selectOption(column);
      assert.equal(await field(editor, '새 값의 형식').inputValue(), kind);
      assert.equal(await role(editor, 'textbox', '변경할 값').inputValue(), value);
    }
  }

  await button(grid, '1행 편집').click();
  await field(edit, '변경할 열').selectOption('amount');
  assert.equal(await edit.locator('.fk-action').count(), 0);
  await field(edit, '변경할 열').selectOption('customer_id');
  await openPicker(edit, 'customer_id');
  await capture('desktop');
  await page.setViewportSize({ width: 460, height: 570 });
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.waitForFunction(() => document.documentElement.dataset.colorScheme === 'dark');
  await capture('narrow');
  await next.click();
  await rows.getByText(needle, { exact: true }).waitFor();
  assert.equal(await rows.count(), 7);
  assert.ok(await next.isDisabled());
  await previous.click();
  await rows.nth(29).waitFor();
  await page.setViewportSize(desktop);
  await page.emulateMedia({ colorScheme: 'light' });
  await term.focus();
  await page.keyboard.press('Escape');
  await picker.waitFor({ state: 'hidden' });
  await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'customer_id 참조 행 선택');
  assert.ok(await button(edit, '변경 미리보기').isDisabled());
  await checkDraft(edit, '서울', 1n);

  await openPicker(edit, 'customer_id');
  const top = (await term.boundingBox()).y;
  await term.fill('가'.repeat(129));
  assert.ok(Math.abs((await term.boundingBox()).y - top) < 1, 'Typing moved the search field');
  assert.equal(await rows.count(), 0);
  assert.ok(await button(picker, '검색').isDisabled());
  await term.fill(privateValue);
  await button(picker, '검색').click();
  await picker.getByRole('status').filter({ hasText: '선택할 수 있는 행이 없습니다' }).waitFor();
  await choose(needle);
  await checkDraft(edit, '제주', exactId);
  await button(edit, '변경 미리보기').click();
  await edit.getByText('변경 미리보기 · 1행 / 2열', { exact: true }).waitFor();
  await role(edit, 'region', 'tenant 변경 비교').getByText('제주', { exact: true }).waitFor();
  await role(edit, 'region', 'customer_id 변경 비교').getByText(String(exactId), { exact: true }).waitFor();
  assert.deepEqual(orders(file), original);
  await button(edit, '변경 적용').click();
  await edit.getByRole('alert').filter({ hasText: 'PROD' }).waitFor();
  assert.deepEqual(orders(file), original);
  await field(edit, '운영 환경 확인').fill('PROD');
  await button(edit, '변경 적용').click();
  await edit.waitFor({ state: 'hidden' });
  await grid.getByText(String(exactId), { exact: true }).waitFor();
  assert.deepEqual(orders(file), updated);

  // Choosing a composite key in a multi-row edit must only stage the current row.
  await button(page, '행 선택').click();
  await field(grid, '이 페이지의 행 모두 선택').check();
  await button(page, '선택한 행 편집').click();
  const bulk = role(page, 'dialog', 'SQLite 여러 행 편집');
  await field(bulk, '편집할 행').selectOption('1');
  await field(bulk, '변경할 열').selectOption('tenant');
  await openPicker(bulk, 'tenant');
  await choose('바다물산');
  await checkDraft(bulk, '인천', 501n);
  await field(bulk, '편집할 행').selectOption('0');
  await checkDraft(bulk, '제주', exactId);
  await button(bulk, '변경 미리보기').click();
  await bulk.getByText('변경 미리보기 · 1행 / 2셀', { exact: true }).waitFor();
  await role(bulk, 'region', '2행 tenant 변경 비교').getByText('인천', { exact: true }).waitFor();
  await button(bulk, '닫기').last().click();
  await button(bulk, '변경 버리기').click();
  await bulk.waitFor({ state: 'hidden' });
  await button(page, '행 선택').click();
  assert.deepEqual(orders(file), updated);

  await button(page, '행 추가').click();
  const insert = role(page, 'dialog', 'SQLite 행 추가');
  await field(insert, 'amount 값').fill('54,000원');
  await openPicker(insert, 'tenant');
  await choose(needle);
  assert.equal(await field(insert, 'tenant 값').inputValue(), '제주');
  assert.equal(await field(insert, 'customer_id 값 형식').inputValue(), 'integer');
  assert.equal(await field(insert, 'customer_id 값').inputValue(), String(exactId));
  await button(insert, '행 추가 미리보기').click();
  const preview = role(insert, 'region', '추가할 행');
  await preview.getByText(String(exactId), { exact: true }).waitFor();
  await preview.getByText('54,000원', { exact: true }).waitFor();
  assert.deepEqual(orders(file), updated);
  await field(insert, '운영 환경 확인 · PROD 입력').fill('PROD');
  await button(insert, '행 추가 적용').click();
  await insert.waitFor({ state: 'hidden' });
  await grid.getByText('54,000원', { exact: true }).waitFor();
  assert.deepEqual(orders(file), [...updated, [3n, '제주', exactId, '54,000원']]);

  // One source field can reference multiple parents. Changing the constraint
  // resets the search and never reuses the previous parent's results.
  await button(explorer, 'shipping').click();
  await grid.getByText('a', { exact: true }).waitFor();
  await button(grid, '1행 편집').click();
  await button(edit, 'area 참조 행 선택').click();
  const relation = role(picker, 'combobox', '참조 관계');
  await rows.nth(1).waitFor();
  assert.equal(await relation.locator('option').count(), 2);
  await relation.selectOption({ label: 'main.districts · code' });
  await rows.getByText('서울 강서구', { exact: true }).waitFor();
  await term.fill('강서');
  await term.press('Enter');
  await rows.getByText('서울 강서구', { exact: true }).waitFor();
  assert.equal(await rows.count(), 1);
  await relation.selectOption({ label: 'main.depots · code' });
  await rows.getByText('서부 창고', { exact: true }).waitFor();
  assert.equal(await term.inputValue(), '');
  assert.equal(await rows.count(), 2);
  await button(rows.filter({ hasText: '동부 창고' }), '선택').click();
  await picker.waitFor({ state: 'hidden' });
  assert.equal(await role(edit, 'textbox', '변경할 값').inputValue(), 'b');
  await button(edit, '닫기').last().click();
  await button(edit, '변경 버리기').click();
  await edit.waitFor({ state: 'hidden' });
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
      await page.screenshot({ path: path.join(root, 'fk-failure.png') }).catch(() => {});
      throw error;
    }
    assert.deepEqual(errors, []);
    console.log('SQLite FK picker, paging, literal search, focus, composite PROD edit and insert, multi-row isolation passed.');
  } finally { await browser.close(); }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
