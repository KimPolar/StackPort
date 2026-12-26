// Use a dedicated Windows app, WebView2 profile and data directory under STACKPORT_TEST_ROOT.
const { chromium } = require(process.env.STACKPORT_PLAYWRIGHT_PATH || 'playwright');
const { DatabaseSync } = require('node:sqlite');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = process.env.STACKPORT_TEST_ROOT;
const role = (scope, kind, name) => scope.getByRole(kind, { name, exact: true });
const button = (scope, name) => role(scope, 'button', name);
const label = (scope, name) => scope.getByLabel(name, { exact: true });

async function prepare(page, invoke) {
  const file = path.join(fs.mkdtempSync(path.join(root, 'statistics-')), '주문.sqlite');
  const db = new DatabaseSync(file);
  try {
    db.exec(`
      CREATE TABLE orders (id INTEGER PRIMARY KEY, amount INTEGER, status TEXT, price REAL, exact_id INTEGER);
      WITH RECURSIVE ids(id) AS (VALUES(1) UNION ALL SELECT id + 1 FROM ids WHERE id < 150)
      INSERT INTO orders SELECT id, CASE WHEN id % 10 <> 0 THEN id END,
        CASE WHEN id % 5 = 0 THEN '' WHEN id % 4 = 0 THEN NULL
             WHEN id % 2 = 0 THEN '결제 대기' ELSE '배송 완료' END,
        id + 0.25, 9007199254740962 + id FROM ids;
    `);
  } finally { db.close(); }
  const project = await invoke('create_project', { name: '열 통계 검증' });
  await invoke('create_sqlite_profile', { projectId: project.id, name: '주문', path: file, environment: 'DEV' });
  await page.reload();
  await label(page, '프로젝트').selectOption(project.id);
  const explorer = role(page, 'complementary', '작업 공간 탐색기');
  await button(explorer, '주문 DEV').click();
  await button(explorer, 'orders').click();
  const grid = page.locator('.database-results');
  await grid.getByText('100개 행', { exact: true }).waitFor();

  await grid.getByText('필터 및 정렬', { exact: true }).click();
  await button(grid, '조건 추가').click();
  await label(grid, '필터 1 열').selectOption('id');
  await label(grid, '필터 1 연산자').selectOption('ge');
  await label(grid, '필터 1 값 형식').selectOption('integer');
  await label(grid, '필터 1 값').fill('31');
  await button(grid, '정렬 열 추가').click();
  await label(grid, '정렬 1 열').selectOption('id');
  await button(grid, '적용').click();
  await grid.getByText('orders · 조회 SQL · 필터 1개 · 정렬 1개', { exact: true }).waitFor();
  await grid.locator('.table-wrap tbody tr').first().getByText('31.25', { exact: true }).waitFor();
  // An unapplied draft must never change the scope of a full scan or next page.
  await label(grid, '필터 1 값').fill('145');
  await grid.getByText('필터 및 정렬', { exact: true }).click();

  await button(grid, '열 설정').click();
  const layout = role(page, 'dialog', '열 설정');
  await label(layout, 'id 표시').uncheck();
  await label(layout, 'price 표시 형식').selectOption('number');
  await label(layout, 'price 소수 자릿수').fill('0');
  await button(layout, '적용').click();
  await layout.waitFor({ state: 'hidden' });
  await grid.locator('td[title="원본 31.25"]').waitFor();
  return grid;
}

async function verify(page, invoke) {
  const desktop = { width: 1640, height: 960 };
  await page.setViewportSize(desktop);
  await page.emulateMedia({ colorScheme: 'light' });
  const grid = await prepare(page, invoke);
  const trigger = button(grid, '열 통계');
  const dialog = role(page, 'dialog', '열 통계');
  const column = role(dialog, 'combobox', '분석할 열');
  const whole = button(dialog, '조회 조건 전체');
  const selection = button(dialog, '선택한 행');
  const summary = dialog.locator('[aria-label="열 요약"]');
  const metric = name => summary.locator('dt').filter({ hasText: new RegExp('^' + name + '$') })
    .locator('xpath=following-sibling::dd[1]');

  async function expectMetrics(values) {
    for (const [name, expected] of Object.entries(values)) {
      const text = (await metric(name).innerText()).replaceAll(',', '').trim();
      if (expected instanceof RegExp) assert.match(text, expected, name + ' = ' + text);
      // Keep the displayed digits intact even for integers outside Number's safe range.
      else assert.equal(text.replace(/\.0+$/, ''), String(expected), name);
    }
  }
  async function capture(suffix) {
    await page.waitForFunction(() => document.fonts.status === 'loaded');
    assert.ok(await dialog.evaluate(node => {
      const box = node.getBoundingClientRect();
      return box.left >= -1 && box.top >= -1 && box.right <= innerWidth + 1 && box.bottom <= innerHeight + 1
        && node.scrollWidth <= node.clientWidth + 1 && [...node.querySelectorAll('*')].every(item =>
          !['auto', 'scroll'].includes(getComputedStyle(item).overflowX) || item.scrollWidth <= item.clientWidth + 1);
    }), suffix + ' overflows the viewport or requires horizontal scrolling');
    await dialog.screenshot({ path: path.join(root, 'grid-statistics-' + suffix + '.png') });
  }
  async function close(escape = false) {
    if (escape) await page.keyboard.press('Escape');
    else await button(dialog, '닫기').first().click();
    await dialog.waitFor({ state: 'hidden' });
    await trigger.and(page.locator(':focus')).waitFor();
  }

  await trigger.click();
  await column.waitFor();
  assert.deepEqual(await column.locator('option').allTextContents(), ['amount', 'status', 'price', 'exact_id']);
  await column.selectOption({ label: 'amount' });
  await expectMetrics({ '행 수': 100, '고유값': 90, NULL: /^10\D+10(?:\.0+)?%/, '숫자': 90,
    '합계': 7200, '평균': 80, '최솟값': 31, '최댓값': 129 });
  await role(dialog, 'region', '숫자 분포').waitFor();
  assert.match(await dialog.innerText(), /90개가 모두 한 번씩/);
  await capture('page');
  await dialog.locator('summary').click();
  await role(dialog, 'combobox', '비교할 열').selectOption({ label: 'status' });
  assert.match(await dialog.innerText(), /다대일/);
  assert.match(await dialog.innerText(), /30행을 제외/);
  await capture('profile');
  await dialog.locator('summary').click();
  await whole.click();
  await metric('행 수').filter({ hasText: '120' }).waitFor();
  await expectMetrics({ '행 수': 120, '고유값': 108, NULL: /^12\D+10(?:\.0+)?%/, '숫자': 108,
    '합계': 9720, '평균': 90, '최솟값': 31, '최댓값': 149 });
  await role(dialog, 'region', '숫자 분포').waitFor();
  await capture('filtered');
  await column.selectOption({ label: 'status' });
  await expectMetrics({ '행 수': 120, '고유값': 3, NULL: /^24\D+20(?:\.0+)?%/, '빈 문자열': /^24\D+20(?:\.0+)?%/ });
  await button(dialog, '전체 통계 다시 조회').click();
  await button(dialog, '현재 페이지').click();
  await column.selectOption({ label: 'status' });
  await expectMetrics({ '행 수': 100, '고유값': 3, NULL: /^20\D+20(?:\.0+)?%/, '빈 문자열': /^20\D+20(?:\.0+)?%/ });
  await dialog.locator('summary').click();
  await role(dialog, 'combobox', '비교할 열').selectOption({ label: 'amount' });
  assert.match(await dialog.innerText(), /일대다/);
  await role(dialog, 'region', '문자열 패턴').waitFor();
  await dialog.locator('summary').click();
  const frequency = role(dialog, 'region', '자주 나온 값');
  assert.match(await frequency.innerText(), /배송 완료/);
  assert.match(await frequency.innerText(), /결제 대기/);
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.waitForFunction(() => document.documentElement.dataset.colorScheme === 'dark');
  await capture('frequency-dark');
  await page.setViewportSize({ width: 430, height: 500 });
  await capture('narrow-dark');
  await page.setViewportSize(desktop);
  await close(true);

  await button(grid, '행 선택').click();
  await label(grid, '1행 선택').check();
  await label(grid, '3행 선택').check();
  await trigger.click();
  await selection.waitFor();
  await column.selectOption({ label: 'price' });
  await expectMetrics({ '행 수': 2, '합계': '64.5', '평균': '32.25', '최솟값': '31.25', '최댓값': '33.25' });
  await column.selectOption({ label: 'exact_id' });
  await expectMetrics({ '고유값': 2, '합계': '18014398509481988', '평균': '9007199254740994',
    '최솟값': '9007199254740993', '최댓값': '9007199254740995' });
  await page.setViewportSize({ width: 410, height: 480 });
  await capture('precise-narrow');
  await page.setViewportSize(desktop);
  await button(dialog, '현재 페이지').click();
  await expectMetrics({ '행 수': 100 });
  await selection.click();
  await expectMetrics({ '행 수': 2 });
  await close();
  assert.ok(await label(grid, '1행 선택').isChecked());
  assert.ok(await label(grid, '3행 선택').isChecked());

  await button(grid, '다음 페이지').click();
  await grid.getByText('20개 행', { exact: true }).waitFor();
  await trigger.click();
  await column.waitFor();
  assert.equal(await selection.count(), 0);
  await column.selectOption({ label: 'amount' });
  await expectMetrics({ '행 수': 20, '합계': 2520, '평균': 140, '최솟값': 131, '최댓값': 149 });
  await close();

  // Duplicate SQL column aliases must remain addressable by position.
  await button(page, 'SQL 편집기').click();
  const editor = role(page, 'textbox', 'SQL 쿼리');
  const sql = 'SELECT id AS sample, -id AS sample FROM orders WHERE id <= 3 ORDER BY id;';
  await editor.fill(sql);
  await editor.press('Control+Enter');
  await grid.getByText('3개 행', { exact: true }).waitFor();
  await trigger.click();
  await column.waitFor();
  assert.equal(await whole.count(), 0);
  await column.selectOption('0');
  await expectMetrics({ '행 수': 3, '합계': 6 });
  await column.selectOption('1');
  await expectMetrics({ '행 수': 3, '합계': -6, '평균': -2, '최솟값': -3, '최댓값': -1 });
  await close(true);
  assert.equal(await editor.inputValue(), sql);

  const repeated = 'SELECT abs(id % 19 - 9) + (id % 4) AS 수량, NULL AS 메모, zeroblob(9) AS 파일 FROM orders ORDER BY id;';
  await editor.fill(repeated);
  await editor.press('Control+Enter');
  await grid.getByText('100개 행', { exact: true }).waitFor();
  await trigger.click();
  const distribution = role(dialog, 'region', '숫자 분포');
  const last = distribution.getByRole('button').last();
  await last.focus();
  assert.equal(await last.getAttribute('aria-pressed'), 'true');
  await role(dialog, 'region', '자주 나온 값').waitFor();
  await page.emulateMedia({ colorScheme: 'light' });
  await page.waitForFunction(() => document.documentElement.dataset.colorScheme === 'light');
  await capture('distribution');
  await column.selectOption({ label: '메모' });
  await expectMetrics({ '행 수': 100, NULL: /^100\D+100%/, '고유값': 0 });
  assert.match(await dialog.innerText(), /모든 행이 NULL/);
  await column.selectOption({ label: '파일' });
  await expectMetrics({ '행 수': 100, '고유값': 0 });
  assert.match(await dialog.innerText(), /100개는 행 수에만/);
  await close();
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
      await page.screenshot({ path: path.join(root, 'grid-statistics-failure.png') }).catch(() => {});
      throw error;
    }
    assert.deepEqual(errors, []);
    console.log('Filtered SQLite column statistics, page and selected rows, exact values, missing data, SQL aliases and responsive dialog passed.');
  } finally { await browser.close(); }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
