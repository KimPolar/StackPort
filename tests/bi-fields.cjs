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
  db.exec("CREATE TABLE sales(order_code TEXT, branch TEXT, ordered TEXT, price INTEGER, quantity INTEGER, protected TEXT)");
  const insert = db.prepare('INSERT INTO sales VALUES (?, ?, ?, ?, ?, ?)');
  for (const [i, row] of [
    ['서울', '2026-01-04', 4500, 3], ['부산', '2026-01-12', 3500, 2],
    ['서울', '2026-02-05', 2500, 2], ['부산', '2026-02-11', 4000, 3],
    ['서울', '2026-03-02', 5000, 2], ['부산', '2026-03-10', 2200, 1],
    ['대전', '2026-02-13', 1250, 1], ['대전', '2026-03-21', 6800, 2],
  ].entries()) insert.run('00' + (i + 1), ...row, 'fixture-private-' + i);
}

// Window totals use the unfiltered source. Applying the threshold must
// change the monthly sums without changing the total of a retained branch.
function expected(db, high = false, divisor = 100) {
  const cte = "WITH orders AS (SELECT branch, strftime('%Y-%m', ordered) AS month, price * quantity AS cents," +
    " price * quantity * 1.0 / ? AS amount FROM sales)," +
    " totals AS (SELECT *, CASE WHEN amount >= 100 THEN '대량' ELSE '일반' END AS grade," +
    ' SUM(amount) OVER (PARTITION BY branch) AS total FROM orders),' +
    " shown AS (SELECT * FROM totals WHERE ? = 0 OR grade = '대량') ";
  const read = sql => db.prepare(cte + sql).all(divisor, Number(high));
  return {
    months: read('SELECT month, SUM(amount) AS amount, COUNT(*) AS n FROM shown GROUP BY month ORDER BY month'),
    branches: read('SELECT branch, MAX(total) AS total FROM shown GROUP BY branch'),
    details: read("SELECT cents, amount, month, grade, total FROM shown WHERE month='2026-02'"),
  };
}

async function verify(page, invoke, file, db) {
  const errors = [];
  page.on('pageerror', error => errors.push(String(error)));
  assert.ok((await invoke('column_mask_settings')).locked.includes('protected'));
  const project = await invoke('create_project', { name: '주문 분석' });
  const projectId = project.id;
  await invoke('create_sqlite_profile', { projectId, name: '주문 내역', path: file, environment: 'DEV' });
  await page.reload();
  await page.getByLabel('프로젝트', { exact: true }).selectOption(projectId);
  const explorer = role(page, 'complementary', '작업 공간 탐색기');
  await button(explorer, '주문 내역 DEV').click();
  await button(explorer, 'sales').click();
  await button(page, '대시보드').click();
  const dashboard = role(page, 'dialog', '결과 대시보드');
  await button(dashboard, '전체 조회').click();
  await dashboard.getByText('전체 조회 · 8행', { exact: true }).waitFor();
  const editor = role(page, 'dialog', '계산 필드');
  const field = label => role(editor, ['필드 이름', '숫자 상수', '참일 때', '거짓일 때'].includes(label) ? 'textbox' : 'combobox', label);
  async function edit(name) {
    await button(dashboard, '계산 필드').click();
    await button(editor, name).click();
    assert.equal(await field('필드 이름').inputValue(), name);
  }
  async function submit(action) {
    assert.doesNotMatch(await editor.evaluate(el => el.outerHTML), secret);
    await button(editor, action).click();
    await editor.waitFor({ state: 'detached' });
  }
  async function add(name, type, column, configure) {
    await button(dashboard, '계산 필드').click();
    if (name !== '임시 번호') await button(editor, '필드 추가').click();
    await field('계산 유형').selectOption(type);
    await field('필드 이름').fill(name);
    await field('기준 열').selectOption({ label: column });
    await configure();
    await submit('추가');
  }
  await add('임시 번호', 'convert', 'order_code', () => field('변환 형식').selectOption('number'));
  await add('주문 센트', 'math', 'price', async () => {
    await field('연산자').selectOption('multiply');
    await field('계산 대상').selectOption('column');
    await field('대상 열').selectOption({ label: 'quantity' });
  });
  await add('주문 금액', 'math', '주문 센트', async () => {
    await field('연산자').selectOption('divide');
    await field('계산 대상').selectOption('literal');
    await field('숫자 상수').fill('10');
  });
  await add('주문 월', 'date', 'ordered', () => field('날짜 단위').selectOption('month'));
  await add('주문 등급', 'condition', '주문 금액', async () => {
    await field('연산자').selectOption('gte');
    await field('비교 대상').selectOption('literal');
    await field('숫자 상수').fill('100');
    await field('참일 때').fill('대량');
    await field('거짓일 때').fill('일반');
  });
  await add('지점 매출', 'window', '주문 금액', async () => {
    await field('집계 방식').selectOption('sum');
    await field('묶을 열').selectOption({ label: 'branch' });
  });

  const left = dashboard.locator('.bi-tile').first(), right = dashboard.locator('.bi-tile').last();
  async function configure(tile, title, kind, dimension, rollup, measure, sort) {
    await button(tile, '차트 설정').click();
    const inspector = role(dashboard, 'region', '차트 설정');
    await inspector.getByLabel('차트 종류').selectOption(kind);
    await inspector.getByLabel('제목').fill(title);
    await inspector.getByLabel('그룹 기준').selectOption({ label: dimension });
    await inspector.getByLabel('집계 방식').selectOption(rollup);
    await inspector.getByLabel('측정값').selectOption({ label: measure });
    await inspector.getByLabel('정렬').selectOption(sort);
    await button(inspector, '완료').click();
    await inspector.waitFor({ state: 'detached' });
  }
  async function check({ months, branches }) {
    const labels = tile => tile.locator('.bi-plot svg g[role="button"]').evaluateAll(nodes =>
      nodes.map(node => node.getAttribute('aria-label')));
    const sums = months.map(row => row.month + ' · ' + row.amount);
    await button(left, sums[0]).waitFor();
    assert.deepEqual(await labels(left), sums);
    assert.deepEqual((await labels(right)).sort(), branches.map(row => row.branch + ' · ' + row.total).sort());
    assert.doesNotMatch(await dashboard.evaluate(el => el.outerHTML), secret);
  }
  await configure(left, '월별 매출 추이', 'line', '주문 월', 'sum', '주문 금액', 'label');
  await configure(right, '지점별 전체 매출', 'horizontal', 'branch', 'max', '지점 매출', 'desc');
  await check(expected(db, false, 10));
  await edit('주문 금액');
  assert.ok(await button(editor, '삭제').isDisabled());
  await field('숫자 상수').fill('0');
  await button(editor, '수정').click();
  await editor.getByRole('alert').filter({ hasText: '0으로 나눌 수 없습니다' }).waitFor();
  await field('숫자 상수').fill('100');
  await submit('수정');
  const all = expected(db);
  await check(all);
  // A hidden page still owns its field references. Removing an earlier,
  // unused field from a different tab must rebind both hidden charts.
  await button(dashboard, '페이지 추가').click();
  const pageDialog = role(page, 'dialog', '페이지 추가');
  await pageDialog.getByLabel('페이지 이름').fill('원본 열만');
  await button(pageDialog, '추가').click();
  const activeTab = name => dashboard.getByRole('tab', { name, exact: true, selected: true }).waitFor();
  await activeTab('원본 열만');
  await edit('주문 월');
  assert.ok(await button(editor, '삭제').isDisabled());
  await button(editor, '닫기').click();
  await editor.waitFor({ state: 'detached' });
  await edit('임시 번호');
  await submit('삭제');
  await activeTab('원본 열만');
  await button(dashboard, '페이지 관리').click();
  const manage = role(page, 'dialog', '페이지 관리');
  await button(manage, '페이지 삭제').click();
  await button(manage, '삭제 확인').click();
  await activeTab('페이지 1');
  await check(all);
  await edit('주문 등급');
  const preview = role(editor, 'table', '계산 예시');
  assert.deepEqual(await preview.locator('tbody tr').evaluateAll(rows =>
    rows.map(row => Array.from(row.cells, cell => cell.textContent).join('|'))),
    ['135|대량', '70|일반', '50|일반', '120|대량']);
  await editor.screenshot({ path: path.join(root, 'calculated-field.png') });
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.waitForSelector('html[data-color-scheme="dark"]');
  await page.setViewportSize({ width: 470, height: 750 });
  assert.ok(await editor.evaluate(el => el.scrollWidth <= el.clientWidth));
  await editor.screenshot({ path: path.join(root, 'calculated-field-narrow.png') });
  await page.emulateMedia({ colorScheme: 'light' });
  await page.waitForSelector('html[data-color-scheme="light"]');
  await page.setViewportSize({ width: 1450, height: 930 });
  await page.keyboard.press('Escape');
  await editor.waitFor({ state: 'detached' });
  await dashboard.screenshot({ path: path.join(root, 'calculated-dashboard.png') });

  await button(left, '데이터 검증').click();
  const report = role(page, 'dialog', '데이터 검증');
  await button(role(report, 'table', '집계 결과'), '2026-02').click();
  const detail = role(report, 'table', '집계 원본 행');
  const shown = await detail.locator('tbody tr').evaluateAll(rows => rows.map(row =>
    Array.from(row.querySelectorAll('td'), cell => cell.textContent).slice(-5).join('|')));
  assert.deepEqual(shown.sort(), all.details.map(row => Object.values(row).join('|')).sort());
  assert.doesNotMatch(await report.evaluate(el => el.outerHTML), secret);
  await button(report, '닫기').click();

  await button(dashboard, '공통 필터').click();
  await dashboard.getByLabel('필터 열').selectOption({ label: '주문 등급' });
  await dashboard.getByLabel('필터 값 검색').fill('대량');
  await button(dashboard, '적용').click();
  const filtered = expected(db, true);
  await dashboard.getByText('필터 결과 4행', { exact: true }).waitFor();
  await check(filtered);
  const destination = path.join(root, 'calculated.csv');
  await button(left, '차트 내보내기').click();
  const csv = role(page, 'dialog', '차트 내보내기');
  await csv.getByLabel('파일 형식').selectOption('csv');
  await csv.getByLabel('새 CSV 파일 경로').fill(destination);
  await button(csv, 'CSV 저장').click();
  await csv.getByRole('status').filter({ hasText: 'CSV 저장 완료' }).waitFor();
  await button(csv, '완료').click();
  assert.deepEqual(fs.readFileSync(destination, 'utf8').replace(/^\uFEFF/, '').trimEnd().split(/\r?\n/), [
    '"주문 월","합계 · 주문 금액","집계에 사용한 행","반올림"',
    ...filtered.months.map(row => '"' + row.month + '",' + row.amount + ',' + row.n + ',"아니요"'),
  ]);

  await button(dashboard, '대시보드 저장').click();
  const save = role(page, 'dialog', '대시보드 저장');
  await save.getByLabel('대시보드 이름').fill('주문 실적');
  await save.getByLabel('다시 열 때').selectOption({ label: 'SQLite · sales' });
  await button(save, '저장').click();
  const version = dashboard.getByText('주문 실적 · v1', { exact: true });
  await version.waitFor();
  const [record] = await invoke('list_dashboards', { projectId });
  const read = () => invoke('read_dashboard', { projectId, id: record.id, revision: 1 });
  const { layout } = await read();
  assert.deepEqual(layout.fields.map(item => item.name), ['주문 센트', '주문 금액', '주문 월', '주문 등급', '지점 매출']);
  assert.equal(layout.columns.length, 4);
  assert.deepEqual(layout.filter_columns, [layout.columns.length + 3]);
  assert.doesNotMatch(JSON.stringify(layout), /임시 번호|서울|부산|대전|2026-|price|quantity|branch|ordered|order_code|protected|fixture-private-|SELECT/i);
  await button(dashboard, '닫기').click();
  await dashboard.waitFor({ state: 'detached' });

  db.exec("UPDATE sales SET quantity = 4 WHERE order_code = '001'");
  await button(explorer, '저장한 대시보드').click();
  await button(role(page, 'dialog', '저장한 대시보드'), '원본 확인').click();
  await button(role(page, 'dialog', '대시보드 원본 확인'), '조회 후 열기').click();
  await version.waitFor();
  await check(expected(db));
  await button(dashboard, '주문 등급 · 값 선택').click();
  await dashboard.getByLabel('필터 값 검색').fill('대량');
  await button(dashboard, '적용').click();
  await check(expected(db, true));
  db.exec("UPDATE sales SET quantity = 3 WHERE order_code = '002'");
  await button(dashboard, '새로고침').click();
  await dashboard.getByText('필터 결과 5행', { exact: true }).waitFor();
  await check(expected(db, true));
  assert.deepEqual((await read()).layout, layout);
  await button(dashboard, '계산 필드').click();
  await button(editor, '필드 추가').click();
  await field('필드 이름').fill('protected');
  await button(editor, '추가').click();
  await editor.getByRole('alert').filter({ hasText: '마스킹' }).waitFor();
  await field('필드 이름').fill('주문 금액');
  await editor.getByRole('alert').filter({ hasText: '다른 계산 필드' }).waitFor();
  await button(editor, '취소').click();
  await check(expected(db, true));
  await edit('주문 금액');
  await field('계산 유형').selectOption('convert');
  await field('변환 형식').selectOption('text');
  await button(editor, '수정').click();
  await editor.getByRole('alert').filter({ hasText: '숫자여야' }).waitFor();
  await button(editor, '취소').click();
  await edit('주문 등급');
  await field('참일 때').fill('고액');
  await submit('수정');
  await button(dashboard, '주문 등급 · 값 선택').waitFor();
  await check(expected(db));
  await add('지점 매출 3등분', 'math', '지점 매출', async () => {
    await field('연산자').selectOption('divide');
    await field('계산 대상').selectOption('literal');
    await field('숫자 상수').fill('3');
  });
  await configure(right, '분할 금액', 'horizontal', 'branch', 'max', '지점 매출 3등분', 'desc');
  await button(right, '부산 · ≈82.333333333333').waitFor();
  await button(right, '서울 · 110').waitFor();
  const rounded = path.join(root, 'rounded.csv');
  await button(right, '차트 내보내기').click();
  await csv.getByLabel('파일 형식').selectOption('csv');
  await csv.getByLabel('새 CSV 파일 경로').fill(rounded);
  await button(csv, 'CSV 저장').click();
  await csv.getByRole('status').filter({ hasText: 'CSV 저장 완료' }).waitFor();
  await button(csv, '완료').click();
  const written = fs.readFileSync(rounded, 'utf8');
  assert.ok(written.includes('"부산",82.333333333333,3,"예"'));
  assert.ok(written.includes('"서울",110,3,"아니요"'));
  await button(dashboard, '닫기').click();
  await button(role(page, 'alertdialog', '변경한 차트 닫기'), '저장하지 않고 닫기').click();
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
    const file = path.join(root, 'fields.sqlite');
    assert.ok(!fs.existsSync(file));
    const db = new DatabaseSync(file);
    try { seed(db); await verify(page, invoke, file, db); }
    finally { db.close(); }
    console.log('Calculated fields, masking, dependency edits, drill-down, CSV, restore and refresh match SQLite.');
  } catch (error) {
    await page.screenshot({ path: path.join(root, 'fields-failure.png') }).catch(() => {});
    throw error;
  } finally { await browser.close(); }
}
run().catch(error => { console.error(error); process.exitCode = 1; });
