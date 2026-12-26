// Run only against a fresh isolated Windows app and WebView2 profile.
const { chromium } = require(process.env.STACKPORT_PLAYWRIGHT_PATH || 'playwright');
const { DatabaseSync } = require('node:sqlite');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = process.env.STACKPORT_TEST_ROOT;
const role = (scope, kind, name) => scope.getByRole(kind, { name, exact: true });
const button = (scope, name) => role(scope, 'button', name);
const big = '9007199254740993';
const key = { kind: 'integer', value: big };

function prepareFile() {
  const file = path.join(fs.mkdtempSync(path.join(root, 'rel-')), '참조.sqlite');
  const db = new DatabaseSync(file);
  try {
    db.exec([
      'PRAGMA foreign_keys = ON;',
      'CREATE TABLE company(tenant TEXT COLLATE NOCASE, id INTEGER, title TEXT, PRIMARY KEY(id, tenant)) WITHOUT ROWID;',
      "INSERT INTO company VALUES ('East',9007199254740993,'동부 물류'), ('West',9007199254740993,'서부 물류'),",
      "  (printf('%4500s','긴 값'),42,'긴 참조 키');",
      'CREATE TABLE orders(id INTEGER PRIMARY KEY, tenant TEXT, company_id INTEGER, title TEXT,',
      '  FOREIGN KEY (company_id, tenant) REFERENCES company);',
      'WITH RECURSIVE ids(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM ids WHERE i<125)',
      "INSERT INTO orders SELECT i, CASE WHEN i<=5 THEN 'west' ELSE 'east' END, 9007199254740993, printf('주문 %03d', i) FROM ids;",
      "INSERT INTO orders VALUES (126,NULL,9007199254740993,'미배정 주문'), (127,printf('%4500s','긴 값'),42,'긴 키 주문');",
      'CREATE TABLE staff(id INTEGER PRIMARY KEY, name TEXT);',
      "INSERT INTO staff VALUES (1,'접수 담당'), (2,'배송 담당');",
      'CREATE TABLE deliveries(order_id INTEGER REFERENCES orders(id), note TEXT,',
      '  receiver INTEGER REFERENCES staff(id), courier INTEGER REFERENCES staff(id));',
      "INSERT INTO deliveries VALUES (111,'출고 확인',1,2), (111,'배송 중',1,2), (112,'다른 주문',1,2);",
    ].join('\n'));
  } finally { db.close(); }
  return file;
}

async function checkNative(invoke, id) {
  const links = await invoke('sqlite_relations', { id, table: 'company' });
  assert.equal(links.length, 1);
  const [child] = links;
  assert.deepEqual(child.columns, ['id', 'tenant']);
  assert.deepEqual(child.target_columns, ['company_id', 'tenant']);
  const read = (relation, request) => invoke('sqlite_related_page', {
    id, table: 'company', request, input: { relation, values: [key, { kind: 'text', value: 'East' }], page: 2 },
  });
  const token = await invoke('prepare_query');
  assert.equal(await invoke('cancel_query', { token }), true);
  await assert.rejects(read(child, token), /중단|취소/);
  await assert.rejects(read({ ...child, table: 'deliveries' }, await invoke('prepare_query')));
  const last = await read(child, await invoke('prepare_query'));
  assert.equal(last.rows.length, 20);
  assert.ok(!last.has_next);
  assert.equal(last.rows[0][2].display, big);
  assert.equal(last.rows[0][3].display, '주문 106');
}

async function verify(page, invoke) {
  const desktop = { width: 1500, height: 940 };
  await page.setViewportSize(desktop);
  await page.emulateMedia({ colorScheme: 'light' });
  const file = prepareFile();
  const project = await invoke('create_project', { name: '참조 탐색 검증' });
  const profile = await invoke('create_sqlite_profile', {
    projectId: project.id, name: '물류', path: file, environment: 'PROD',
  });
  await checkNative(invoke, profile.id);
  await page.reload();
  await page.getByLabel('프로젝트', { exact: true }).selectOption(project.id);
  const explorer = role(page, 'complementary', '작업 공간 탐색기');
  await button(explorer, '물류 PROD').click();
  await button(explorer, 'orders').click();
  const original = page.locator('.database-results:visible .table-wrap table');
  const filters = page.locator('.table-query-controls:visible');
  await original.getByText('주문 001', { exact: true }).waitFor();
  await filters.getByText('필터 및 정렬', { exact: true }).click();
  await button(filters, '조건 추가').click();
  await filters.getByLabel('필터 1 열').selectOption('id');
  await filters.getByLabel('필터 1 연산자').selectOption('ge');
  await filters.getByLabel('필터 1 값 형식').selectOption('integer');
  const filterValue = filters.getByLabel('필터 1 값', { exact: true });
  await filterValue.fill('11');
  await button(filters, '적용').click();
  const first = original.locator('tbody tr').first();
  await first.getByText('주문 011', { exact: true }).waitFor();
  await button(page, '다음 페이지').click();
  await first.getByText('주문 111', { exact: true }).waitFor();
  // Preserve both the applied filter and the separately edited draft.
  await filterValue.fill('92');
  const trigger = button(first, '101행 참조 탐색');
  const dialog = role(page, 'dialog', '참조 탐색');
  const tabs = role(dialog, 'tablist', '참조 탭');
  const tab = name => role(tabs, 'tab', name).first();
  const parent = button(dialog, '부모 main.company 열기');
  const child = button(dialog, '자식 main.orders 열기');
  const linked = name => role(dialog, 'table', 'main.' + name + ' 관련 행');
  const company = linked('company');
  const orders = linked('orders');
  const forward = button(dialog, '다음 관련 행 페이지');
  const back = button(dialog, '이전 관련 행 페이지');

  async function capture(name) {
    await page.waitForFunction(() => document.fonts.status === 'loaded');
    assert.ok(await dialog.evaluate(el => {
      const rect = el.getBoundingClientRect();
      return rect.left >= -1 && rect.top >= -1 && rect.right <= innerWidth + 1
        && rect.bottom <= innerHeight + 1 && el.scrollWidth <= el.clientWidth + 1;
    }), 'Dialog clipped at ' + name);
    await dialog.screenshot({ path: path.join(root, 'relations-' + name + '.png') });
  }

  await trigger.click();
  await parent.waitFor();
  await button(dialog, '자식 main.deliveries 열기').waitFor();
  assert.equal(await tab('관계 목록').getAttribute('aria-selected'), 'true');
  await capture('list');
  await parent.click();
  await company.getByText('동부 물류', { exact: true }).waitFor();
  assert.equal(await company.locator('tbody tr').count(), 1);
  await company.getByText(big, { exact: true }).waitFor();
  await tab('main.company').press('Home');
  await parent.click();
  assert.equal(await tabs.getByRole('tab').count(), 2, 'Opening the same link reused its tab');
  await button(company, '1행 참조 탐색').click();
  await child.click();
  await orders.getByText('주문 006', { exact: true }).waitFor();
  assert.equal(await orders.locator('tbody tr').count(), 50);
  assert.ok(await back.isDisabled());
  await capture('result');
  await forward.click();
  await orders.getByText('주문 056', { exact: true }).waitFor();
  await forward.click();
  await orders.getByText('주문 125', { exact: true }).waitFor();
  assert.equal(await orders.locator('tbody tr').count(), 20);
  assert.ok(await forward.isDisabled());
  await page.setViewportSize({ width: 480, height: 560 });
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.waitForFunction(() => document.documentElement.dataset.colorScheme === 'dark');
  await capture('narrow');
  await back.click();
  await orders.getByText('주문 056', { exact: true }).waitFor();
  await page.setViewportSize(desktop);
  await page.emulateMedia({ colorScheme: 'light' });
  await tab('main.orders').press('ArrowLeft');
  await company.getByText('동부 물류', { exact: true }).waitFor();
  const db = new DatabaseSync(file);
  try { db.exec("UPDATE company SET title='동부 물류센터' WHERE tenant='East';"); }
  finally { db.close(); }
  await button(dialog, '새로 고침').click();
  await company.getByText('동부 물류센터', { exact: true }).waitFor();
  await tab('main.company').press('End');
  await orders.getByText('주문 056', { exact: true }).waitFor();
  await button(dialog, 'main.company 탭 닫기').click();
  assert.equal(await tab('main.company').count(), 0);
  await tab('main.orders').press('Delete');
  await child.waitFor();
  await button(dialog, '원본 행').click();
  await parent.waitFor();
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden' });
  await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === '101행 참조 탐색');
  assert.equal(await filterValue.inputValue(), '92');
  await first.getByText('주문 111', { exact: true }).waitFor();
  assert.equal(await original.locator('tbody tr').count(), 17);

  await trigger.click();
  await button(dialog, '자식 main.deliveries 열기').click();
  const delivery = linked('deliveries');
  await delivery.getByText('출고 확인', { exact: true }).waitFor();
  await delivery.getByText('배송 중', { exact: true }).waitFor();
  assert.equal(await delivery.locator('tbody tr').count(), 2);
  await button(delivery, '1행 참조 탐색').click();
  await button(dialog, '부모 main.staff · receiver → id 열기').click();
  await linked('staff').getByText('접수 담당', { exact: true }).waitFor();
  await tab('관계 목록').click();
  await button(dialog, '부모 main.staff · courier → id 열기').click();
  await linked('staff').getByText('배송 담당', { exact: true }).waitFor();
  assert.match(await tab('#2 main.staff').getAttribute('title'), /receiver/);
  assert.match(await tab('#3 main.staff').getAttribute('title'), /courier/);
  await capture('same-table');
  await button(dialog, '#3 main.staff 탭 닫기').click();
  assert.equal(await tab('main.staff').getAttribute('aria-selected'), 'true');
  await linked('staff').getByText('접수 담당', { exact: true }).waitFor();
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden' });
  for (const number of [116, 117]) {
    await button(original, number + '행 참조 탐색').click();
    await parent.waitFor();
    assert.ok(await parent.isDisabled(), 'NULL and truncated keys must not open incomplete matches');
    assert.match(await parent.innerText(), number === 116 ? /NULL/ : /잘렸거나|넘습니다/);
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'hidden' });
  }
  await button(page, '이전 페이지').click();
  await first.getByText('주문 011', { exact: true }).waitFor();
  assert.equal(await filterValue.inputValue(), '92');
  await checkRecordForm(page, file);
  await first.getByText('주문 011', { exact: true }).waitFor();
  assert.equal(await filterValue.inputValue(), '92');
}

async function checkRecordForm(page, file) {
  const trigger = button(page, '행 보기');
  const dialog = role(page, 'dialog', '행 보기');
  const action = name => button(dialog, name);
  const jump = dialog.getByLabel('이동할 행 번호', { exact: true });
  const field = name => dialog.locator('.record-fields').getByText(name, { exact: true });
  const position = number => dialog.locator('.record-position').filter({ hasText: new RegExp('^' + number + '행') }).waitFor();
  await trigger.click();
  await field('주문 011').waitFor();
  await jump.fill('0');
  await jump.press('Enter');
  await dialog.getByRole('alert').filter({ hasText: '1 이상의 행 번호' }).waitFor();
  await action('마지막 행').click();
  await position(117);
  await field('긴 키 주문').waitFor();
  assert.ok(await action('다음 행').isDisabled());
  await action('이전 행').click();
  await field('NULL').waitFor();
  await jump.fill('101');
  await jump.press('Enter');
  await field('주문 111').waitFor();
  await field('9007199254740993').waitFor();
  await action('북마크 추가').click();
  await action('101행 북마크로 이동').waitFor();
  await dialog.screenshot({ path: path.join(root, 'record-form.png') });
  const stored = await page.evaluate(() => localStorage.getItem('stackport.record-bookmarks.v1'));
  assert.doesNotMatch(stored, /주문|참조|orders|9007199254740993/);
  await action('이전 행').click();
  await field('주문 110').waitFor();
  await page.keyboard.press('Control+Home');
  await field('주문 011').waitFor();
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden' });
  await trigger.click();
  await action('101행 북마크로 이동').click();
  await field('주문 111').waitFor();
  await page.setViewportSize({ width: 460, height: 565 });
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.waitForFunction(() => document.documentElement.dataset.colorScheme === 'dark');
  await dialog.screenshot({ path: path.join(root, 'record-form-narrow.png') });
  assert.ok(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth + 1 && el.scrollHeight <= el.clientHeight + 1));
  const filter = dialog.getByLabel('열 이름으로 찾기', { exact: true });
  await filter.fill('TITLE');
  assert.equal(await dialog.locator('.record-fields dd').count(), 1);
  await field('주문 111').waitFor();
  await filter.fill('');
  await action('첫 행').click();
  await position(1);
  const db = new DatabaseSync(file);
  try { db.exec("UPDATE orders SET title='다른 내용' WHERE id=111"); } finally { db.close(); }
  await action('101행 북마크로 이동').click();
  await dialog.getByRole('alert').filter({ hasText: '저장한 행과 현재 위치의 값이 다릅니다' }).waitFor();
  await field('주문 011').waitFor();
  await action('101행 북마크 삭제').click();
  await action('101행 북마크로 이동').waitFor({ state: 'hidden' });
  await page.evaluate(() => {
    localStorage.setItem('stackport.record-bookmarks.v1', JSON.stringify(Array.from({ length: 500 }, (_, i) => ({
      scope: 'a'.repeat(64), row: i + 1, saved: 1700000000000 + i, stamp: 'b'.repeat(64),
    }))));
  });
  const bookmarks = () => page.evaluate(() => JSON.parse(localStorage.getItem('stackport.record-bookmarks.v1')));
  const full = await bookmarks();
  await action('북마크 추가').click();
  await action('취소').click();
  assert.deepEqual(await bookmarks(), full);
  await action('북마크 추가').click();
  await action('북마크 교체').click();
  await action('1행 북마크로 이동').waitFor();
  const updated = await bookmarks();
  assert.equal(updated.length, 500);
  assert.deepEqual(updated.slice(1), full.slice(1));
  assert.notEqual(updated[0].scope, full[0].scope);
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden' });
  await page.setViewportSize({ width: 1500, height: 940 });
  await page.emulateMedia({ colorScheme: 'light' });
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
      await page.screenshot({ path: path.join(root, 'relations-failure.png') }).catch(() => {});
      throw error;
    }
    assert.deepEqual(errors, []);
    console.log('SQLite relationship tabs, composite keys, reverse paging, disabled keys, refresh and original view preservation passed.');
  } finally { await browser.close(); }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
