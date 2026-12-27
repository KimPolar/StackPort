// SP-BI-008 and SP-AT-020. Isolated Windows WebView2 with STACKPORT_MASK_COLUMNS=["protected"].
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { chromium } = require(process.env.STACKPORT_PLAYWRIGHT_PATH || 'playwright');
const root = process.env.STACKPORT_TEST_ROOT;
const role = (scope, kind, name) => scope.getByRole(kind, { name, exact: true });
const button = (scope, name) => role(scope, 'button', name);
const secret = /fixture-private|protected|••••/i;
const desktop = { width: 1450, height: 930 };
const start = '2024-02-28', end = '2024-03-01', server = '서울-01';

function seed(db) {
  db.exec('CREATE TABLE sales(server TEXT, sold_at TEXT, amount INTEGER, protected TEXT)');
  const insert = db.prepare('INSERT INTO sales VALUES (?, ?, ?, ?)');
  for (const [host, date, amount] of [
    [server, '2024-02-28T00:01:00+14:00', 100],
    [server, '2024-02-29', 175],
    [server, '2024-03-01T23:59:59.125-10:00', 250],
    ['부산-02', '2024-02-29 00:00:00', 150],
    ['부산-02', '2024-03-01', 250],
    ['부산-02', '2024-02-27T23:59:59-08:00', 100],
    [server, '2024-03-02T00:00:00+14:00', 225],
    [server, '2024-02-30', 200],
    [server, null, 200],
    [server, '2024-02-29', 99],
    [server, '2024-02-29', 251],
    [server, '2024-02-29', null],
    [server, '2024-04-01', 9007199254740992n],
    ['대전-03', '2024-04-01', 9007199254740993n],
    [server, '2024-04-01', 9007199254740994n],
  ]) insert.run(host, date, amount, 'fixture-private-' + host);
}

// Use the source calendar day. Validate the date by normalizing it in SQLite
// so the nonexistent 30 February cannot match by lexical comparison.
const byDate = "date(substr(sold_at, 1, 10), '+0 days') = substr(sold_at, 1, 10) AND substr(sold_at, 1, 10) BETWEEN ? AND ?";
function expected(db, selected = false) {
  const where = ' WHERE ' + byDate + ' AND amount BETWEEN 100 AND 250' + (selected ? ' AND server = ?' : '');
  const args = selected ? [start, end, server] : [start, end];
  const groups = db.prepare('SELECT server, SUM(amount) AS total, COUNT(*) AS n FROM sales' + where +
    ' GROUP BY server ORDER BY SUM(amount) DESC').all(...args);
  const details = db.prepare('SELECT server, sold_at, amount FROM sales' + where + ' ORDER BY rowid').all(...args);
  return { groups, details };
}

async function verify(page, invoke, filename, db) {
  const errors = [];
  page.on('pageerror', error => errors.push(String(error)));
  assert.ok((await invoke('column_mask_settings')).locked.includes('protected'));
  const project = await invoke('create_project', { name: '공통 필터 검증' });
  await invoke('create_sqlite_profile', { projectId: project.id, name: '지점 매출', path: filename, environment: 'DEV' });
  await page.reload();
  await page.getByLabel('프로젝트', { exact: true }).selectOption(project.id);
  const explorer = role(page, 'complementary', '작업 공간 탐색기');
  await button(explorer, '지점 매출 DEV').click();
  await button(explorer, 'sales').click();
  await button(page, '대시보드').click();
  const board = role(page, 'dialog', '결과 대시보드');
  const tiles = board.locator('.bi-tile'), chart = tiles.first();
  const editor = role(board, 'group', '공통 필터 설정');
  const field = name => name === '필터 열' || name === '필터 방식'
    ? role(editor, 'combobox', name) : editor.getByLabel(name, { exact: true });
  const rows = n => board.getByText('필터 결과 ' + n + '행', { exact: true }).waitFor();
  const total = () => chart.locator('footer strong').getAttribute('title');
  const capture = name => board.screenshot({ path: path.join(root, name + '.png') });

  async function edit(column, kind) {
    await button(board, '공통 필터').click();
    await field('필터 열').selectOption({ label: column });
    await field('필터 방식').selectOption(kind);
    assert.doesNotMatch(await editor.evaluate(el => el.outerHTML), secret);
  }
  async function apply() {
    await button(editor, '적용').click();
    await editor.waitFor({ state: 'detached' });
  }
  async function checkCharts({ groups, details }) {
    await rows(details.length);
    assert.equal(await tiles.count(), 2);
    assert.equal(await total(), String(groups.reduce((sum, row) => sum + row.total, 0)));
    assert.equal(await tiles.last().locator('footer strong').getAttribute('title'), String(details.length));
    const labels = await chart.locator('svg g[role="button"]').evaluateAll(list => list.map(el => el.getAttribute('aria-label')));
    assert.deepEqual(labels, groups.map(row => row.server + ' · ' + row.total));
    assert.doesNotMatch(await board.evaluate(el => el.outerHTML), secret);
  }
  async function checkCsv(name, groups) {
    const destination = path.join(root, name + '.csv');
    assert.ok(!fs.existsSync(destination));
    await button(chart, '차트 내보내기').click();
    const dialog = role(page, 'dialog', '차트 내보내기');
    await dialog.getByLabel('파일 형식').selectOption('csv');
    await dialog.getByLabel('새 CSV 파일 경로').fill(destination);
    await button(dialog, 'CSV 저장').click();
    await dialog.getByRole('status').filter({ hasText: 'CSV 저장 완료' }).waitFor();
    await button(dialog, '완료').click();
    await dialog.waitFor({ state: 'detached' });
    const text = fs.readFileSync(destination, 'utf8').replace(/^\uFEFF/, '');
    assert.doesNotMatch(text, secret);
    assert.deepEqual(text.trimEnd().split(/\r?\n/), [
      '"server","합계 · amount","집계에 사용한 행","반올림"',
      ...groups.map(row => '"' + row.server + '",' + row.total + ',' + row.n + ',"아니요"'),
    ]);
  }

  await button(board, '전체 조회').click();
  await board.getByText('전체 조회 · 15행', { exact: true }).waitFor();
  await edit('amount', 'number');
  const lower = field('최솟값'), upper = field('최댓값');
  const exact = '9007199254740993';
  await lower.fill(exact);
  await upper.fill(exact);
  await apply();
  await rows(1);
  const only = db.prepare('SELECT server, CAST(amount AS TEXT) AS total FROM sales WHERE amount = ?').get(BigInt(exact));
  assert.equal(await total(), only.total);
  await button(chart, only.server + ' · ' + only.total).waitFor();
  await button(board, 'amount · ' + exact + ' ~ ' + exact).click();
  assert.equal(await lower.inputValue(), exact);
  await lower.fill('9007199254740992');
  await editor.getByText('적용 시 2행', { exact: true }).waitFor();
  await lower.press('Escape');
  await editor.waitFor({ state: 'detached' });
  await rows(1);
  await button(board, '필터 모두 해제').click();

  await edit('sold_at', 'date');
  await field('시작일').fill(start);
  await field('종료일').fill(end);
  await apply();
  await rows(db.prepare('SELECT COUNT(*) AS n FROM sales WHERE ' + byDate).get(start, end).n);
  await edit('amount', 'number');
  await lower.fill('251');
  await upper.fill('99');
  assert.ok(await button(editor, '적용').isDisabled());
  await lower.fill('99');
  await upper.fill('251');
  await field('최솟값 슬라이더').press('ArrowRight');
  await field('최댓값 슬라이더').press('ArrowLeft');
  assert.equal(await lower.inputValue(), '100');
  assert.equal(await upper.inputValue(), '250');
  await editor.getByText('적용 시 5행', { exact: true }).waitFor();
  await capture('ranges-number');
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.waitForSelector('html[data-color-scheme="dark"]');
  await page.setViewportSize({ width: 400, height: 800 });
  await editor.scrollIntoViewIfNeeded();
  for (const region of [board, editor]) assert.ok(await region.evaluate(el => el.scrollWidth <= el.clientWidth));
  await capture('ranges-narrow-dark');
  await page.setViewportSize(desktop);
  await page.emulateMedia({ colorScheme: 'light' });
  await page.waitForSelector('html[data-color-scheme="light"]');
  await apply();
  const combined = expected(db);
  assert.equal(combined.details.length, 5);
  await checkCharts(combined);
  await checkCsv('combined', combined.groups);

  await edit('server', 'value');
  await field('필터 이름').fill('운영 환경');
  await field('필터 값 검색').fill(server);
  await button(editor, '목록에 추가').click();
  await field('필터 값 검색').fill('부산');
  await button(editor, '목록에 추가').click();
  await editor.getByText('적용 시 5행', { exact: true }).waitFor();
  await apply();
  await checkCharts(combined);
  await button(board, '운영 환경 = ' + server + ', 부산-02').click();
  assert.equal(await field('필터 이름').inputValue(), '운영 환경');
  await capture('ranges-multiple');
  await role(editor, 'group', '선택한 필터 값').getByRole('button', { name: /부산-02/ }).click();
  await editor.getByText('적용 시 3행', { exact: true }).waitFor();
  await apply();
  const before = expected(db, true);
  assert.equal(before.details.length, 3);
  await checkCharts(before);
  await capture('ranges-applied');
  db.exec("INSERT INTO sales VALUES ('서울-01','2024-02-29',140,'fixture-private-new')," +
    "('서울-01','2024-02-29',260,'fixture-private-high'),('서울-01','2024-03-02',140,'fixture-private-late')," +
    "('부산-02','2024-02-29',140,'fixture-private-server')");
  await checkCharts(before);
  await button(board, '새로고침').click();
  await board.getByText('전체 조회 · 19행', { exact: true }).waitFor();
  const fresh = expected(db, true);
  assert.equal(fresh.details.length, 4);
  await checkCharts(fresh);
  await checkCsv('refreshed', fresh.groups);
  await button(chart, '데이터 검증').click();
  const inspect = role(page, 'dialog', '데이터 검증');
  const table = role(inspect, 'table', '집계 원본 행');
  await table.waitFor();
  const visible = await table.locator('tbody tr').evaluateAll(list => list.map(row =>
    Array.from(row.querySelectorAll('td'), cell => cell.textContent)));
  assert.deepEqual(visible, fresh.details.map(row => [row.server, row.sold_at, String(row.amount)]));
  assert.doesNotMatch(await inspect.evaluate(el => el.outerHTML), secret);
  await button(inspect, '닫기').click();
  await inspect.waitFor({ state: 'detached' });

  await button(board, '대시보드 저장').click();
  const save = role(page, 'dialog', '대시보드 저장');
  await save.getByLabel('대시보드 이름').fill('지점별 기간 분석');
  await save.getByLabel('다시 열 때').selectOption({ label: 'SQLite · sales' });
  await button(save, '저장').click();
  const version = board.getByText('지점별 기간 분석 · v1', { exact: true });
  await version.waitFor();
  const [saved] = await invoke('list_dashboards', { projectId: project.id });
  const { layout } = await invoke('read_dashboard', { projectId: project.id, id: saved.id, revision: 1 });
  assert.equal(layout.filter_columns.length, 3);
  assert.deepEqual(layout.controls.map(({ mode, name }) => [mode, name]).sort(),
    [['date', ''], ['number', ''], ['value', '운영 환경']]);
  assert.ok(layout.columns.every(name => /^[a-f0-9]{64}$/.test(name)));
  assert.doesNotMatch(JSON.stringify(layout), secret);
  assert.doesNotMatch(JSON.stringify(layout), /server|sold_at|amount|서울-01|부산-02|2024-0|9007199254740993|"(?:lower|upper|values|100|250)"/);
  await button(board, '닫기').click();
  await board.waitFor({ state: 'detached' });
  await button(explorer, '저장한 대시보드').click();
  await button(role(page, 'dialog', '저장한 대시보드'), '원본 확인').click();
  await button(role(page, 'dialog', '대시보드 원본 확인'), '조회 후 열기').click();
  await version.waitFor();
  await rows(19);
  for (const [label, kind, fields] of [
    ['운영 환경', 'value', ['필터 값 검색']],
    ['sold_at', 'date', ['시작일', '종료일']],
    ['amount', 'number', ['최솟값', '최댓값']],
  ]) {
    await button(board, label + ' · 값 선택').click();
    assert.equal(await field('필터 방식').inputValue(), kind);
    for (const name of fields) assert.equal(await field(name).inputValue(), '');
    await button(editor, '취소').click();
    await editor.waitFor({ state: 'detached' });
    await rows(19);
  }
  db.exec("WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<225) " +
    "INSERT INTO sales SELECT printf('node-%03d', i), '2024-02-29', i, 'fixture-private' FROM n");
  await button(board, '새로고침').click();
  await rows(244);
  await button(board, '운영 환경 · 값 선택').click();
  await field('필터 값 검색').fill('node-225');
  await apply();
  await rows(1);
  await button(board, '운영 환경 = node-225').click();
  assert.equal(await field('필터 값').locator('option:checked').innerText(), 'node-225');
  assert.equal(await field('필터 값').locator('option').count(), 200);
  await field('필터 이름').fill('서울\t지점');
  assert.ok(await button(editor, '적용').isDisabled());
  await field('필터 이름').fill('amount');
  await apply();
  await button(board, 'amount (server) = node-225').click();
  await field('필터 이름').fill('운영 환경');
  await field('필터 값 검색').fill('node-224');
  await button(editor, '목록에 추가').click();
  await apply();
  await rows(2);
  await button(board, '운영 환경 = node-225, node-224').click();
  const selected = role(editor, 'group', '선택한 필터 값');
  await selected.getByRole('button', { name: /node-224/ }).click();
  await selected.getByRole('button', { name: /node-225/ }).click();
  assert.ok(await button(editor, '적용').isDisabled());
  await button(editor, '취소').click();
  await rows(2);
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
    page.setDefaultTimeout(12_000);
    await page.setViewportSize(desktop);
    await page.emulateMedia({ colorScheme: 'light' });
    await button(page, '명령 팔레트').waitFor();
    const invoke = (name, args) => page.evaluate(({ name, args }) => window.__TAURI_INTERNALS__.invoke(name, args), { name, args });
    const info = await invoke('get_runtime_info');
    const rel = path.relative(fs.realpathSync.native(root), fs.realpathSync.native(info.data_directory));
    assert.ok(rel && !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep));
    const file = path.join(root, 'ranges.sqlite');
    assert.ok(!fs.existsSync(file));
    const db = new DatabaseSync(file);
    try { seed(db); await verify(page, invoke, file, db); }
    finally { db.close(); }
    console.log('SQLite ranges, sliders, chart totals, source dates, CSV, refresh and private filter restoration passed.');
  } catch (error) {
    await page.screenshot({ path: path.join(root, 'ranges-failure.png') }).catch(() => {});
    throw error;
  } finally { await browser.close(); }
}
run().catch(error => { console.error(error); process.exitCode = 1; });
