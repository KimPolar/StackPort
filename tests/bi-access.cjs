// SP-BI-011. Fresh Windows WebView2 instance with STACKPORT_MASK_COLUMNS=["protected"].
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { chromium } = require(process.env.STACKPORT_PLAYWRIGHT_PATH || 'playwright');
const root = process.env.STACKPORT_TEST_ROOT;
const desktop = { width: 1450, height: 930 };
const role = (scope, kind, name) => scope.getByRole(kind, { name, exact: true });
const button = (scope, name) => role(scope, 'button', name);
const dialog = (page, name) => role(page, 'dialog', name);
const masked = /fixture-private|protected|••••/i;
const profile = '수도권 물류센터 월별 출고 정산 자료';
const table = 'monthly_distribution_center_shipments';
const title = '물류 운영팀 정기 보고용 물류센터별 월간 출고 현황';
const chart = '센터별 출고 수량';

async function verify(page, invoke) {
  const errors = [];
  page.on('pageerror', error => errors.push(String(error)));
  assert.ok((await invoke('column_mask_settings')).locked.includes('protected'));
  const { id: projectId } = await invoke('create_project', { name: '물류 운영 분석' });
  const select = () => page.getByLabel('프로젝트', { exact: true }).selectOption(projectId);
  const explorer = role(page, 'complementary', '작업 공간 탐색기');
  const board = dialog(page, '결과 대시보드');
  const first = board.locator('.bi-tile').first();
  const directory = fs.mkdtempSync(path.join(root, 'data-'));
  const file = path.join(directory, '물류센터 월별 출고 집계.sqlite');
  const offline = path.join(directory, 'offline.sqlite');
  const db = new DatabaseSync(file);
  let totals;
  try {
    db.exec('CREATE TABLE ' + table + '(center TEXT, units INTEGER, protected TEXT)');
    const insert = db.prepare('INSERT INTO ' + table + ' VALUES (?, ?, ?)');
    insert.run('인천항', 23, 'fixture-private-1');
    insert.run('인천항', 39, 'fixture-private-2');
    insert.run('이천동부', 18, 'fixture-private-3');
    await invoke('create_sqlite_profile', { projectId, name: profile, path: file, environment: 'DEV' });
    await page.reload();
    await select();
    await button(explorer, profile + ' DEV').click();
    await button(explorer, table).click();
    await button(page, '대시보드').click();
    await button(board, '전체 조회').click();
    await board.getByText('전체 조회 · 3행', { exact: true }).waitFor();
    await button(first, '인천항 · 62').waitFor();
    await button(first, '차트 설정').click();
    const inspector = role(board, 'region', '차트 설정');
    await inspector.getByLabel('제목').fill(chart);
    await button(inspector, '완료').click();
    await button(board, '대시보드 저장').click();
    const save = dialog(page, '대시보드 저장');
    await save.getByLabel('대시보드 이름').fill(title);
    await save.getByLabel('다시 열 때').selectOption({ label: 'SQLite · ' + table });
    await button(save, '저장').click();
    await board.getByText(title + ' · v1', { exact: true }).waitFor();
    await button(board, '닫기').click();
    await board.waitFor({ state: 'detached' });
    await page.reload();
    await select();
    // A successful retry must read the restored file, not the original result.
    insert.run('이천동부', 51, 'fixture-private-4');
    totals = db.prepare('SELECT center, SUM(units) AS total FROM ' + table +
      ' GROUP BY center ORDER BY total DESC').all();
  } finally { db.close(); }

  // Move only the SQLite fixture in the freshly allocated directory.
  assert.ok(!fs.existsSync(offline));
  fs.renameSync(file, offline);
  const review = dialog(page, '대시보드 원본 확인');
  const open = button(review, '조회 후 열기');
  async function capture(name) {
    assert.ok(await review.evaluate(el => el.scrollWidth <= el.clientWidth &&
      [...el.querySelectorAll('dd, details, .bi-origin, .dialog-actions')].every(node =>
        node.scrollWidth <= node.clientWidth + 1)), 'Review must fit without horizontal scrolling');
    await review.screenshot({ path: path.join(root, 'access-' + name + '.png') });
  }
  try {
    await button(explorer, '저장한 대시보드').click();
    const library = dialog(page, '저장한 대시보드');
    await button(library, title).click();
    const preview = role(library, 'region', '대시보드 미리보기');
    await preview.getByText(chart, { exact: true }).waitFor();
    assert.match(await preview.innerText(), /Windows 계정/);
    assert.doesNotMatch(await preview.evaluate(el => el.outerHTML), /인천항|이천동부|\.sqlite|fixture-private|protected/i);
    assert.equal(await preview.locator('.bi-plot').count(), 0);
    await button(library, '원본 확인').click();
    await review.getByText('현재 Windows 계정', { exact: true }).waitFor();
    await review.getByText('읽기 전용', { exact: true }).waitFor();
    await review.getByText(profile + ' · DEV', { exact: true }).waitFor();
    await review.getByText('테이블 또는 뷰 · ' + table, { exact: true }).waitFor();
    assert.ok((await review.innerText()).includes(path.basename(file)));
    assert.ok(!fs.existsSync(file));
    await capture('review');
    await page.setViewportSize({ width: 440, height: 650 });
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.waitForSelector('html[data-color-scheme="dark"]');
    const access = review.locator('details').filter({ hasText: '원본 권한이 없다면' });
    const summary = access.locator('summary');
    assert.equal((await summary.innerText()).trim(), '원본 권한이 없다면');
    await summary.press('Enter');
    const advice = access.getByText(/PDF.*PNG/);
    await advice.waitFor();
    await advice.scrollIntoViewIfNeeded();
    await capture('narrow-dark');
    await summary.press('Enter');
    await page.setViewportSize(desktop);
    await page.emulateMedia({ colorScheme: 'light' });
    await page.waitForSelector('html[data-color-scheme="light"]');

    await open.click();
    const error = review.getByRole('alert');
    await error.waitFor();
    assert.match(await error.innerText(), /원본 파일을 찾을 수 없습니다.*복원/);
    assert.doesNotMatch(await error.innerText(), /SELECT|\.sqlite|fixture-private|protected|monthly_distribution_center_shipments/i);
    assert.equal(await board.count(), 0);
    assert.ok(!fs.existsSync(file), 'Opening a missing source must not create an empty DB');
    await capture('error');
  } finally {
    if (!fs.existsSync(file)) fs.renameSync(offline, file);
  }
  await open.click();
  await review.waitFor({ state: 'detached' });
  await board.getByText('전체 조회 · 4행', { exact: true }).waitFor();
  const labels = await first.locator('svg g[role="button"]').evaluateAll(nodes =>
    nodes.map(node => node.getAttribute('aria-label')));
  assert.deepEqual(labels, totals.map(row => row.center + ' · ' + row.total));
  assert.doesNotMatch(await board.evaluate(el => el.outerHTML), masked);
  await button(board, '닫기').click();
  await board.waitFor({ state: 'detached' });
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
    await verify(page, invoke);
    console.log('Saved layout, Windows access guidance, unavailable SQLite source, retry and fresh masked totals passed.');
  } finally { await browser.close(); }
}

run().catch(error => { console.error(error); process.exitCode = 1; });
