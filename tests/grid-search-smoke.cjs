// Run only against a fresh Windows app and a private WebView2 profile under STACKPORT_TEST_ROOT.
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
  const file = path.join(fs.mkdtempSync(path.join(root, 'grid-search-')), '배송.sqlite');
  const db = new DatabaseSync(file);
  try {
    db.exec(`
      CREATE TABLE shipments(id INTEGER PRIMARY KEY, origin TEXT, destination TEXT, service TEXT, memo TEXT);
      WITH RECURSIVE ids(id) AS (VALUES(1) UNION ALL SELECT id+1 FROM ids WHERE id<125)
      INSERT INTO shipments SELECT id,
        CASE WHEN id IN (1,98,101) THEN '서울' WHEN id=2 THEN '서울 동부'
             WHEN id%3=0 THEN '인천' WHEN id%3=1 THEN '대전' ELSE '광주' END,
        CASE WHEN id=3 THEN '서울역' WHEN id=100 THEN '서울'
             WHEN id%2=0 THEN '제주' ELSE '부산' END,
        CASE id WHEN 1 THEN 'Mail' WHEN 2 THEN 'mail' WHEN 3 THEN 'MAIL'
                WHEN 4 THEN 'AirMail' ELSE 'Express' END,
        CASE id WHEN 1 THEN NULL WHEN 2 THEN '' WHEN 3 THEN 'NULL' ELSE '일반 배송' END FROM ids;
    `);
  } finally { db.close(); }
  const project = await invoke('create_project', { name: '결과 찾기 검증' });
  await invoke('create_sqlite_profile', { projectId: project.id, name: '배송', path: file, environment: 'DEV' });
  await page.reload();
  await label(page, '프로젝트').selectOption(project.id);
  await button(role(page, 'complementary', '작업 공간 탐색기'), '배송 DEV').click();
  const editor = role(page, 'textbox', 'SQL 쿼리');
  // Two identically named columns must be searchable independently by position.
  const sql = 'SELECT origin AS 경로, destination AS 경로, service AS 유형, memo AS 메모, id AS 배송번호 FROM shipments ORDER BY id;';
  await editor.fill(sql);
  await editor.press('Control+Enter');
  await page.locator('.database-results').getByText('100개 행', { exact: true }).waitFor();
  return { editor, sql };
}

async function verify(page, invoke) {
  await page.setViewportSize({ width: 1460, height: 940 });
  await page.emulateMedia({ colorScheme: 'light' });
  const { editor, sql } = await prepare(page, invoke);
  const grid = page.locator('.database-results');
  const table = grid.locator('.table-wrap').filter({ has: page.locator('tbody tr td.row-number') });
  const trigger = button(grid, '결과 찾기');
  const search = role(page, 'search', '결과 찾기');
  const query = label(search, '찾을 값');
  const column = label(search, '찾을 열');
  const status = search.getByRole('status');
  const toggle = name => button(search, name).click();
  const current = table.locator('td[data-grid-match="current"]');

  // Addresses are one-based data rows and zero-based result columns, excluding the row-number cell.
  async function matches(addresses, active = 0) {
    const expected = addresses.map((address, i) => address + (i === active ? ':current' : ':other'));
    await page.waitForFunction(expected => {
      const cells = document.querySelectorAll('.database-results .table-wrap tbody td[data-grid-match]');
      const found = [...cells].map(td => [td.parentElement.sectionRowIndex + 1, td.cellIndex - 1, td.dataset.gridMatch].join(':'));
      return found.length === expected.length && found.every((address, i) => address === expected[i]);
    }, expected);
  }
  async function capture(suffix) {
    await page.waitForFunction(() => document.fonts.status === 'loaded');
    assert.ok(await search.evaluate(el => el.scrollWidth <= el.clientWidth + 1), 'Search controls overflow horizontally');
    await grid.screenshot({ path: path.join(root, 'grid-search-' + suffix + '.png') });
  }
  async function focused(locator) {
    await locator.and(page.locator(':focus')).waitFor();
  }

  // The same key belongs to the SQL editor when that is where the user is typing.
  await editor.press('Control+f');
  const editorFind = role(page, 'group', '편집기 찾기');
  await editorFind.waitFor();
  assert.equal(await search.count(), 0);
  await label(editorFind, '찾을 텍스트').press('Escape');
  await editorFind.waitFor({ state: 'hidden' });
  await button(page, 'SQL 편집기').click();
  await table.press('Control+f');
  await focused(query);
  assert.equal(await editorFind.count(), 0);
  assert.equal(await column.inputValue(), 'all');
  const all = ['1:0', '2:0', '3:1', '98:0', '100:1'];
  await query.fill('서울');
  await matches(all);
  assert.match(await status.innerText(), /1 \/ 5 · 1행 1열/);
  await capture('korean');
  await query.press('Enter');
  await matches(all, 1);
  await query.press('Shift+Enter');
  await matches(all);
  await query.press('Shift+F3');
  await matches(all, 4);
  assert.match(await status.innerText(), /5 \/ 5 · 100행 2열/);
  await page.waitForFunction(() => {
    const td = document.querySelector('.database-results td[data-grid-match="current"]');
    const scroll = td?.closest('.table-wrap');
    if (!scroll || !scroll.scrollTop) return false;
    const bounds = td.getBoundingClientRect();
    return bounds.bottom <= scroll.getBoundingClientRect().top + scroll.clientHeight + 1
      && bounds.top >= scroll.querySelector('thead th').getBoundingClientRect().bottom - 1;
  });
  await query.press('F3');
  await matches(all);
  await toggle('다음 일치');
  await matches(all, 1);
  await toggle('이전 일치');
  await matches(all);

  await column.selectOption('1');
  await matches(['3:1', '100:1']);
  await toggle('셀 전체 일치');
  await matches(['100:1']);
  await column.selectOption('0');
  await matches(['1:0', '98:0']);
  await toggle('셀 전체 일치');
  await column.selectOption('all');
  await query.fill('mail');
  await matches(['1:2', '2:2', '3:2', '4:2']);
  await toggle('대소문자 구분');
  await matches(['2:2']);
  await toggle('대소문자 구분');
  await query.fill('없는 배송지');
  await status.filter({ hasText: '일치 없음' }).waitFor();
  await matches([]);
  assert.ok(await button(search, '다음 일치').isDisabled());
  await query.fill('NULL');
  await matches(['3:3']);
  assert.equal(await current.innerText(), 'NULL');
  await toggle('정규식');
  await query.fill('[');
  const error = search.getByRole('alert');
  await error.filter({ hasText: '정규식 문법' }).waitFor();
  await matches([]);
  await capture('invalid');
  await query.fill('^$');
  await error.waitFor({ state: 'hidden' });
  await matches(['2:3']);
  // Withhold a single job in this isolated renderer to exercise the real
  // worker deadline without depending on a particular regex engine's speed.
  const stalled = '^배송지연-테스트$';
  await page.evaluate(stalled => {
    const send = Worker.prototype.postMessage;
    Worker.prototype.postMessage = function (message, ...args) {
      if (message?.options?.query !== stalled) return send.call(this, message, ...args);
      Worker.prototype.postMessage = send;
    };
  }, stalled);
  await query.fill(stalled);
  await error.filter({ hasText: '1.5초' }).waitFor();
  await matches([]);
  await query.fill('^서울(역| 동부)$');
  await error.waitFor({ state: 'hidden' });
  await matches(['2:0', '3:1']);
  await query.press('Escape');
  await search.waitFor({ state: 'hidden' });
  await focused(table);
  await matches([]);

  await button(grid, '행 선택').click();
  const check = n => label(table, n + '행 선택');
  await check(2).check();
  await check(3).check();
  await check(4).check();
  await trigger.click();
  await focused(query);
  await query.fill('서울');
  await matches(all);
  await toggle('선택한 행만');
  await matches(['2:0', '3:1']);
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.waitForFunction(() => document.documentElement.dataset.colorScheme === 'dark');
  await page.setViewportSize({ width: 1050, height: 860 });
  await capture('selected-dark');
  await check(2).uncheck();
  await matches(['3:1']);
  await query.press('Enter');
  await matches(['3:1']);
  assert.ok(await check(3).isChecked());
  await column.selectOption('1');
  await matches(['3:1']);

  // The next page has a match only in the first column. Old filters and row indices must be discarded.
  await button(grid, '다음 페이지').click();
  await grid.getByText('25개 행', { exact: true }).waitFor();
  await search.waitFor({ state: 'hidden' });
  await matches([]);
  await trigger.click();
  await focused(query);
  assert.equal(await query.inputValue(), '');
  assert.equal(await column.inputValue(), 'all');
  await query.fill('서울');
  await matches(['1:0']);
  assert.match(await status.innerText(), /101행 1열/);
  await toggle('찾기 닫기');
  await search.waitFor({ state: 'hidden' });
  await matches([]);
  await button(page, 'SQL 편집기').click();
  assert.equal(await editor.inputValue(), sql);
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
      await page.screenshot({ path: path.join(root, 'grid-search-failure.png') }).catch(() => {});
      throw error;
    }
    assert.deepEqual(errors, []);
    console.log('SQLite result search, Korean text, filtering, keyboard navigation, regex recovery and page reset passed.');
  } finally { await browser.close(); }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
