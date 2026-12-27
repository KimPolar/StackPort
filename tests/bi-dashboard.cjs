// Run against a fresh Windows WebView2 instance with STACKPORT_MASK_COLUMNS=["protected"].
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { chromium } = require(process.env.STACKPORT_PLAYWRIGHT_PATH || 'playwright');
const root = process.env.STACKPORT_TEST_ROOT;
const role = (scope, kind, name) => scope.getByRole(kind, { name, exact: true });
const button = (scope, name) => role(scope, 'button', name);
const secret = /fixture-private-|protected|••••/i;

function seed(db) {
  db.exec('CREATE TABLE sales(region TEXT, units INTEGER, amount REAL, protected TEXT); BEGIN;');
  const insert = db.prepare('INSERT INTO sales VALUES (?, ?, ?, ?)');
  const regions = ['서울', '부산', '대전', '광주'];
  for (let row = 0; row < 40; row++) {
    for (const [index, name] of regions.entries()) {
      insert.run(name, [4, 6, 2, 5][index], [10, 18, 14, 5][index] + (row % 2 ? 0.25 : -0.25),
        'fixture-private-' + row + '-' + index);
    }
  }
  db.exec('COMMIT');
}

function expected(db, region = null) {
  return db.prepare('SELECT region, SUM(amount) AS amount, SUM(units) AS units, COUNT(*) AS n FROM sales ' +
    'WHERE ? IS NULL OR region = ? GROUP BY region ORDER BY SUM(amount) DESC').all(region, region);
}

async function checkCharts(dialog, rows) {
  const tiles = dialog.locator('.bi-tile');
  assert.equal(await tiles.count(), 2);
  for (const [index, metric] of ['amount', 'units'].entries()) {
    const tile = tiles.nth(index);
    const marks = tile.locator('svg g[role="button"]');
    const labels = rows.map(row => row.region + ' · ' + row[metric]);
    // Pie and donut tooltips may include a third field for the percentage.
    await tile.getByRole('button', { name: new RegExp('^' + labels[0] + '(?: · |$)') }).waitFor();
    const actual = await marks.evaluateAll(nodes =>
      nodes.map(node => node.getAttribute('aria-label').split(' · ').slice(0, 2).join(' · ')));
    assert.deepEqual(actual.sort(), labels.sort());
  }
  assert.doesNotMatch(await dialog.evaluate(node => node.outerHTML), secret);
}

async function exportChart(page, chart, name, format, rows) {
  const destination = path.join(root, name + '.' + format.toLowerCase());
  assert.ok(!fs.existsSync(destination));
  await button(chart, '차트 내보내기').click();
  const dialog = role(page, 'dialog', '차트 내보내기');
  await dialog.getByLabel('파일 형식').selectOption(format.toLowerCase());
  await dialog.getByLabel('새 ' + format + ' 파일 경로').fill(destination);
  await button(dialog, format + ' 저장').click();
  await dialog.getByRole('status').filter({ hasText: format + ' 저장 완료' }).waitFor();
  await button(dialog, '완료').click();
  await dialog.waitFor({ state: 'detached' });
  const file = fs.readFileSync(destination);
  if (format === 'CSV') {
    const text = file.toString('utf8').replace(/^\uFEFF/, '');
    assert.doesNotMatch(text, secret);
    assert.deepEqual(text.trimEnd().split(/\r?\n/), [
      '"region","합계 · amount","집계에 사용한 행","반올림"',
      ...rows.map(row => '"' + row.region + '",' + row.amount + ',' + row.n + ',"아니요"'),
    ]);
  } else {
    assert.equal(file.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
    assert.equal(file.toString('ascii', 12, 16), 'IHDR');
    assert.ok(file.readUInt32BE(16) >= 560 && file.readUInt32BE(20) >= 280);
    assert.equal(file.toString('ascii', file.length - 8, file.length - 4), 'IEND');
  }
}

async function verifyVersions(page, invoke, projectId, dashboard, explorer, db) {
  const first = dashboard.locator('.bi-tile').first();
  const library = role(page, 'dialog', '저장한 대시보드');
  const save = role(page, 'dialog', '대시보드 저장');
  const name = '분기별 지역 실적';
  const version = n => dashboard.getByText(name + ' · v' + n, { exact: true });
  const discard = role(page, 'alertdialog', '변경한 차트 닫기');
  const close = async dialog => {
    await button(dialog, '닫기').click();
    await dialog.waitFor({ state: 'detached' });
  };
  await page.keyboard.press('Escape');
  await button(discard, '계속 편집').click();
  await button(dashboard, '공통 필터').click();
  await dashboard.getByLabel('필터 값 검색').fill('대전');
  await button(dashboard, '적용').click();
  await dashboard.getByText('필터 결과 40행').waitFor();
  await button(dashboard, '대시보드 저장').click();
  await save.getByLabel('대시보드 이름').fill(name);
  await save.getByLabel('다시 열 때').selectOption({ label: 'SQLite · sales' });
  await save.screenshot({ path: path.join(root, 'save-dashboard.png') });
  await button(save, '저장').click();
  await version(1).waitFor();
  const [record] = await invoke('list_dashboards', { projectId });
  const read = revision => invoke('read_dashboard', { projectId, id: record.id, revision });
  const original = await read(1);
  assert.equal(original.source.kind, 'sqlite_object');
  assert.equal(original.layout.filter_columns.length, 1);
  assert.doesNotMatch(JSON.stringify(original), /대전|region|units|amount|protected|fixture-private|SELECT|\.sqlite/i);
  await button(first, '차트 설정').click();
  const inspector = role(dashboard, 'region', '차트 설정');
  await inspector.getByLabel('제목').fill('지역별 매출 수정');
  await button(inspector, '완료').click();
  await button(dashboard, '닫기').click();
  await button(role(page, 'alertdialog', '변경한 차트 닫기'), '계속 편집').click();
  await button(dashboard, '대시보드 저장').click();
  await button(save, '저장').click();
  await version(2).waitFor();
  assert.equal((await read(2)).layout.charts[0].title, '지역별 매출 수정');
  assert.deepEqual((await read(1)).layout, original.layout);
  await close(dashboard);

  await button(explorer, '저장한 대시보드').click();
  await library.getByLabel('대시보드 검색').fill('없는 이름');
  await library.getByText('검색 결과가 없습니다.').waitFor();
  await library.getByLabel('대시보드 검색').fill('지역');
  await library.getByText('지역별 매출 수정', { exact: true }).waitFor();
  await library.getByLabel('버전 이력').selectOption('1');
  await library.getByText('지역별 매출', { exact: true }).waitFor();
  await library.screenshot({ path: path.join(root, 'saved-dashboard-library.png') });
  await page.setViewportSize({ width: 470, height: 750 });
  await library.getByLabel('대시보드 목록', { exact: true }).waitFor();
  assert.ok(await library.evaluate(el => el.scrollWidth <= el.clientWidth));
  await library.screenshot({ path: path.join(root, 'saved-dashboard-narrow.png') });
  await page.setViewportSize({ width: 1450, height: 930 });
  await button(library, '원본 확인').click();
  const review = role(page, 'dialog', '대시보드 원본 확인');
  await review.getByText('테이블 또는 뷰 · sales').waitFor();
  await button(review, '조회 후 열기').click();
  await version(1).waitFor();
  await dashboard.getByText('필터 결과 160행', { exact: true }).waitFor();
  await button(dashboard, '필터 모두 해제').click();
  await page.keyboard.press('Escape');
  await button(discard, '계속 편집').click();
  await button(dashboard, '공통 필터').click();
  await dashboard.getByLabel('필터 값 검색').fill('부산');
  await button(dashboard, '적용').click();
  await version(1).waitFor();
  await close(dashboard);
  await button(explorer, '저장한 대시보드').click();
  await library.getByLabel('버전 이력').selectOption('1');
  await library.getByText('지역별 매출', { exact: true }).waitFor();
  await button(library, '원본 확인').click();
  await button(review, '조회 후 열기').click();
  await button(dashboard, 'region · 값 선택').click();
  await dashboard.getByLabel('필터 값 검색').fill('부산');
  await button(dashboard, '적용').click();
  await dashboard.getByText('필터 결과 40행').waitFor();
  await first.getByText('지역별 매출', { exact: true }).first().waitFor();
  await button(dashboard, '대시보드 저장').click();
  await button(save, '저장').click();
  await version(3).waitFor();
  assert.deepEqual((await read(3)).layout, original.layout);
  await close(dashboard);

  await button(page, '대시보드').click();
  await button(dashboard, '저장한 대시보드').click();
  await library.getByLabel('버전 이력').selectOption('2');
  await library.getByText('지역별 매출 수정', { exact: true }).waitFor();
  await button(library, '현재 결과에 적용').click();
  await version(2).waitFor();
  await dashboard.getByText('필터 결과 100행', { exact: true }).waitFor();
  await first.getByText('지역별 매출 수정', { exact: true }).first().waitFor();
  await button(dashboard, '저장한 대시보드').click();
  await button(library, '대시보드 삭제').click();
  const remove = role(page, 'alertdialog', '대시보드 삭제');
  await button(remove, '취소').click();
  assert.equal((await read(1)).latest_revision, 3);
  await close(library);
  await close(dashboard);

  // A saved copy uses its own revision to resolve the original SQLite source.
  await button(explorer, '저장한 대시보드').click();
  await button(library, '원본 확인').click();
  await button(review, '조회 후 열기').click();
  await version(3).waitFor();
  await button(dashboard, '대시보드 저장').click();
  await save.getByLabel('저장 방식').selectOption('copy');
  await save.getByLabel('대시보드 이름').fill('지역별 사본');
  await button(save, '저장').click();
  await dashboard.getByText('지역별 사본 · v1').waitFor();
  await button(dashboard, '저장한 대시보드').click();
  await button(library, name).click();
  await role(library, 'heading', name).waitFor();
  await button(library, '대시보드 삭제').click();
  await button(remove, '모든 버전 삭제').click();
  await role(library, 'heading', '지역별 사본').waitFor();
  await close(library);
  db.exec("UPDATE sales SET amount=amount+1 WHERE region='광주'");
  await button(dashboard, '새로고침').click();
  await first.getByRole('button', { name: /^광주 · 240 ·/ }).waitFor();
  await button(dashboard, '저장한 대시보드').click();
  await button(library, '대시보드 삭제').click();
  await button(remove, '모든 버전 삭제').click();
  await library.getByText('저장한 대시보드가 없습니다').waitFor();
  assert.deepEqual(await invoke('list_dashboards', { projectId }), []);
  await close(library);
}

async function verifyDashboard(page, invoke, file, db) {
  const errors = [];
  page.on('pageerror', error => errors.push(String(error)));
  assert.ok((await invoke('column_mask_settings')).locked.includes('protected'));
  const project = await invoke('create_project', { name: '대시보드 검증' });
  await invoke('create_sqlite_profile', { projectId: project.id, name: '지역 매출', path: file, environment: 'DEV' });
  await page.reload();
  await page.getByLabel('프로젝트', { exact: true }).selectOption(project.id);
  const explorer = role(page, 'complementary', '작업 공간 탐색기');
  await button(explorer, '지역 매출 DEV').click();
  await button(explorer, 'sales').click();
  await button(page, '대시보드').click();
  const dashboard = role(page, 'dialog', '결과 대시보드');
  const chart = dashboard.locator('.bi-tile').first();
  await dashboard.getByText('필터 결과 100행', { exact: true }).waitFor();
  await button(dashboard, '전체 조회').click();
  await dashboard.getByText(/전체 조회 · 160행/).first().waitFor();
  const all = expected(db);
  assert.equal(all.length, 4);
  await checkCharts(dashboard, all);
  await dashboard.screenshot({ path: path.join(root, 'dashboard.png') });

  const seoul = expected(db, '서울');
  assert.equal(seoul[0].n, 40);
  await button(chart, '서울 · ' + seoul[0].amount).click();
  await button(dashboard, '공통 필터로 적용').click();
  await dashboard.getByText('필터 결과 40행', { exact: true }).waitFor();
  await checkCharts(dashboard, seoul);
  await exportChart(page, chart, 'seoul', 'CSV', seoul);
  await button(dashboard, '필터 모두 해제').click();
  await checkCharts(dashboard, all);

  await button(chart, '데이터 검증').click();
  const verification = role(page, 'dialog', '데이터 검증');
  const summary = role(verification, 'table', '집계 결과');
  await button(summary, '서울').waitFor();
  assert.deepEqual(await summary.locator('tbody tr').evaluateAll(rows => rows.map(row =>
    Array.from(row.cells, cell => cell.textContent))), all.map(item => [item.region, String(item.amount), String(item.n)]));
  await button(summary, '서울').click();
  const detail = role(verification, 'table', '집계 원본 행');
  await detail.getByText('서울', { exact: true }).first().waitFor();
  const shown = await detail.locator('tbody tr').evaluateAll(rows => rows.map(row =>
    Array.from(row.querySelectorAll('td'), cell => cell.textContent).join('|')));
  const actual = db.prepare('SELECT region, units, amount FROM sales WHERE region=?').all('서울')
    .map(item => [item.region, item.units, item.amount].join('|'));
  assert.deepEqual(shown.sort(), actual.sort());
  assert.doesNotMatch(await verification.evaluate(node => node.outerHTML), secret);
  await verification.screenshot({ path: path.join(root, 'dashboard-validation.png') });
  await button(verification, '닫기').click();
  await verification.waitFor({ state: 'detached' });
  await exportChart(page, chart, 'sales', 'PNG', all);

  // Change only a record beyond the original page. The cached result must
  // stay consistent until an explicit full refresh, including both measures.
  const update = db.prepare('UPDATE sales SET amount=amount+30, units=units+2 WHERE rowid=' +
    '(SELECT MAX(rowid) FROM sales WHERE region=?)').run('서울');
  assert.equal(update.changes, 1);
  await checkCharts(dashboard, all);
  await button(dashboard, '새로고침').click();
  const fresh = expected(db);
  const updated = fresh.find(item => item.region === '서울');
  assert.equal(updated.amount, seoul[0].amount + 30);
  await button(chart, '서울 · ' + updated.amount).waitFor();
  await checkCharts(dashboard, fresh);
  await exportChart(page, chart, 'refreshed', 'CSV', fresh);
  await button(chart, '서울 · ' + updated.amount).click();
  await button(chart, '부산 · 720').click({ modifiers: ['Control'] });
  await button(dashboard, '공통 필터로 적용').click();
  await dashboard.getByText('필터 결과 80행', { exact: true }).waitFor();
  await checkCharts(dashboard, fresh.filter(row => ['서울', '부산'].includes(row.region)));
  await button(dashboard, '필터 모두 해제').click();
  await button(dashboard, '공통 필터').click();
  const filters = role(dashboard, 'group', '공통 필터 설정');
  await filters.getByLabel('필터 값 검색').fill('대전');
  await button(filters, '적용').click();
  await checkCharts(dashboard, expected(db, '대전'));
  await button(dashboard, '필터 모두 해제').click();

  await button(dashboard, '차트 1 순서 변경').press('ArrowRight');
  await button(chart, '서울 · ' + updated.units).waitFor();
  await button(dashboard, '차트 1 순서 변경').press('ArrowRight');
  await checkCharts(dashboard, fresh);
  await button(chart, '차트 설정').click();
  const inspector = role(dashboard, 'region', '차트 설정');
  await inspector.getByLabel('차트 종류').selectOption('donut');
  await inspector.getByLabel('제목').fill('지역별 매출');
  await dashboard.screenshot({ path: path.join(root, 'dashboard-settings.png') });
  await button(inspector, '완료').click();
  await checkCharts(dashboard, fresh);
  await button(dashboard, '차트 추가').click();
  await inspector.getByLabel('차트 종류').selectOption('area');
  await inspector.getByLabel('집계 방식').selectOption('mean');
  await dashboard.locator('.bi-tile').last().getByRole('button', { name: /^서울 · 10\.75$/ }).waitFor();
  await button(inspector, '차트 삭제').click();
  await button(dashboard, '보기 모드').click();
  assert.equal(await button(dashboard, '차트 추가').count(), 0);
  await button(dashboard, '편집 화면으로').click();

  await page.emulateMedia({ colorScheme: 'dark' });
  await page.waitForSelector('html[data-color-scheme="dark"]');
  await page.setViewportSize({ width: 470, height: 770 });
  await button(chart, '차트 설정').click();
  assert.ok(await dashboard.evaluate(el => el.scrollWidth <= el.clientWidth));
  await button(inspector, '완료').click();
  await dashboard.evaluate(el => { el.scrollTop = 0; });
  await dashboard.screenshot({ path: path.join(root, 'dashboard-narrow.png') });
  await page.setViewportSize({ width: 1450, height: 930 });
  await button(dashboard, '대시보드 내보내기').click();
  const exportAll = role(page, 'dialog', '대시보드 내보내기');
  const destination = path.join(root, 'dashboard-export.png');
  await exportAll.getByLabel('새 PNG 파일 경로').fill(destination);
  await button(exportAll, 'PNG 저장').click();
  await exportAll.getByRole('status').filter({ hasText: 'PNG 저장 완료' }).waitFor();
  await button(exportAll, '완료').click();
  assert.equal(fs.readFileSync(destination).readUInt32BE(16), 2336);
  await exportAll.waitFor({ state: 'detached' });
  await dashboard.screenshot({ path: path.join(root, 'dashboard-dark.png') });
  await verifyVersions(page, invoke, project.id, dashboard, explorer, db);
  await button(dashboard, '닫기').click();
  await dashboard.waitFor({ state: 'detached' });

  await button(page, '다음 페이지').click();
  await button(page, '행 선택').click();
  await page.getByLabel('101행 선택', { exact: true }).check();
  await button(page, '대시보드').click();
  await dashboard.getByText('선택한 행 · 1행', { exact: true }).waitFor();
  await button(chart, '데이터 검증').click();
  await detail.getByText('101', { exact: true }).waitFor();
  await button(verification, '닫기').click();
  await verification.waitFor({ state: 'detached' });
  await button(dashboard, '현재 페이지').click();
  await dashboard.getByText('필터 결과 60행', { exact: true }).waitFor();
  await button(dashboard, '닫기').click();
  await dashboard.waitFor({ state: 'detached' });
  await button(page, '행 선택').click();

  await button(page, 'SQL 편집기').click();
  const editor = role(page, 'textbox', 'SQL 쿼리');
  await editor.fill('SELECT region, units, amount, protected FROM sales WHERE units >= :min');
  await editor.press('Control+Enter');
  await page.getByLabel(':min 형식').selectOption('integer');
  await page.getByLabel(':min 값', { exact: true }).fill('5');
  await button(page, '매개변수로 실행').click();
  await page.getByRole('heading', { name: 'SQL 매개변수' }).waitFor({ state: 'hidden' });
  await button(page, '대시보드').click();
  await button(dashboard, '전체 조회').click();
  await dashboard.getByText('전체 조회 · 81행', { exact: true }).waitFor();
  const interval = dashboard.getByLabel('자동 새로고침');
  assert.equal(await interval.inputValue(), '0');
  await interval.selectOption('15');
  db.exec("UPDATE sales SET amount=amount+10 WHERE region='부산'");
  await button(chart, '부산 · 1120').waitFor({ timeout: 24000 });
  db.exec('ALTER TABLE sales RENAME TO archived_sales');
  await button(dashboard, '새로고침').click();
  await dashboard.getByRole('alert').filter({ hasText: '이전 결과' }).waitFor();
  assert.equal(await interval.inputValue(), '0');
  assert.equal(await interval.isDisabled(), true);
  await button(chart, '부산 · 1120').waitFor();
  assert.doesNotMatch(await dashboard.evaluate(node => node.outerHTML), secret);
  await button(dashboard, '닫기').click();
  await dashboard.waitFor({ state: 'detached' });
  assert.deepEqual(errors, []);
}

async function run() {
  assert.match(process.env.STACKPORT_CDP_URL, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.ok(root && path.isAbsolute(root) && root !== path.parse(root).root);
  const browser = await chromium.connectOverCDP(process.env.STACKPORT_CDP_URL);
  const [page] = browser.contexts()[0].pages();
  try {
    page.setDefaultTimeout(12_000);
    await page.setViewportSize({ width: 1450, height: 930 });
    await page.emulateMedia({ colorScheme: 'light' });
    await button(page, '명령 팔레트').waitFor();
    const invoke = (name, args) => page.evaluate(({ name, args }) => window.__TAURI_INTERNALS__.invoke(name, args), { name, args });
    const info = await invoke('get_runtime_info');
    const rel = path.relative(fs.realpathSync.native(root), fs.realpathSync.native(info.data_directory));
    assert.ok(rel && !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep));
    const file = path.join(root, 'dashboard.sqlite');
    assert.ok(!fs.existsSync(file));
    const db = new DatabaseSync(file);
    try {
      seed(db);
      await verifyDashboard(page, invoke, file, db);
    } finally { db.close(); }
    console.log('SQLite dashboard totals, shared filters, drill-down, masking, refresh and chart exports passed.');
  } catch (error) {
    await page.screenshot({ path: path.join(root, 'dashboard-failure.png') }).catch(() => {});
    throw error;
  } finally { await browser.close(); }
}
run().catch(error => { console.error(error); process.exitCode = 1; });
