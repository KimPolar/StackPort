// Run in an isolated Windows app with STACKPORT_MASK_COLUMNS=["protected"].
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { chromium } = require(process.env.STACKPORT_PLAYWRIGHT_PATH || 'playwright');
const root = process.env.STACKPORT_TEST_ROOT;
const role = (scope, kind, name) => scope.getByRole(kind, { name, exact: true });
const button = (scope, name) => role(scope, 'button', name);

function seed(db) {
  db.exec('CREATE TABLE sales(category TEXT, longitude REAL, latitude REAL, amount INTEGER, protected TEXT)');
  const insert = db.prepare('INSERT INTO sales VALUES (?, ?, ?, ?, ?)');
  const categories = ['가전', '생활', '식품', '패션'];
  for (const [lon, lat, amounts] of [
    [-122.42, 37.77, [54, 25, 49, 38]], [-74, 40.71, [51, 48, 60, 22]],
    [-46.63, -23.55, [18, 42, 10, 36]], [2.35, 48.86, [48, 59, 26, 40]],
    [28.04, -26.2, [24, 34, 39, 48]], [55.27, 25.2, [36, 53, 48, 72]],
    [126.98, 37.57, [90, 42, 70, 84]], [151.21, -33.87, [42, 36, 25, 59]],
  ]) {
    categories.forEach((name, i) => insert.run(name, lon, lat, amounts[i], 'fixture-private-' + lon));
  }
}

async function verify(page, invoke, filename, db) {
  const errors = [];
  page.on('pageerror', error => errors.push(String(error)));
  assert.ok((await invoke('column_mask_settings')).locked.includes('protected'));
  const project = await invoke('create_project', { name: '매출 분석' });
  await invoke('create_sqlite_profile', { projectId: project.id, name: '해외 판매', path: filename, environment: 'DEV' });
  await page.reload();
  await page.getByLabel('프로젝트', { exact: true }).selectOption(project.id);
  const explorer = role(page, 'complementary', '작업 공간 탐색기');
  await button(explorer, '해외 판매 DEV').click();
  await button(explorer, 'sales').click();
  await button(page, '대시보드').click();
  const dashboard = role(page, 'dialog', '결과 대시보드');
  await button(dashboard, '전체 조회').click();
  await dashboard.getByText('전체 조회 · 32행', { exact: true }).waitFor();
  const left = dashboard.locator('.bi-tile').first(), right = dashboard.locator('.bi-tile').last();
  const inspector = role(dashboard, 'region', '차트 설정');
  const visited = new Set();
  const capture = name => dashboard.screenshot({ path: path.join(root, name + '.png') });
  const marks = tile => tile.locator('.bi-plot svg g[role="button"]');
  const labels = tile => marks(tile).evaluateAll(nodes => nodes.map(node => node.getAttribute('aria-label')));
  async function csv(tile, name) {
    const file = path.join(root, name + '.csv');
    await button(tile, '차트 내보내기').click();
    const dialog = role(page, 'dialog', '차트 내보내기');
    await dialog.getByLabel('파일 형식').selectOption('csv');
    await dialog.getByLabel('새 CSV 파일 경로').fill(file);
    await button(dialog, 'CSV 저장').click();
    await dialog.getByRole('status').filter({ hasText: 'CSV 저장 완료' }).waitFor();
    await button(dialog, '완료').click();
    await dialog.waitFor({ state: 'detached' });
    const text = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
    assert.doesNotMatch(text, /fixture-private|protected|••••/i);
    return text.trimEnd().split(/\r?\n/);
  }
  const totals = db.prepare('SELECT category, SUM(amount) AS value FROM sales GROUP BY category').all();
  async function configure(tile, kind, title) {
    await button(tile, '차트 설정').click();
    const field = name => inspector.getByLabel(name);
    const picker = field('차트 종류');
    assert.ok((await picker.locator('option').count()) >= 21);
    await picker.selectOption(kind);
    if (title) await field('제목').fill(title);
    const paired = ['map', 'bubble', 'scatter', 'heatmap'].includes(kind);
    const distribution = ['box', 'range', 'histogram'].includes(kind);
    if (paired) {
      const x = field(kind === 'map' ? '경도' : '가로축');
      const y = field(kind === 'map' ? '위도' : '세로축');
      const [a, b] = kind === 'heatmap' ? ['0', '1'] : ['1', '2'];
      if (await y.inputValue() === a) await y.selectOption('3');
      await x.selectOption(a);
      await y.selectOption(b);
    } else if (kind !== 'histogram') await field('그룹 기준').selectOption('0');
    if (!distribution && kind !== 'scatter') await field('집계 방식').selectOption('sum');
    if (kind !== 'scatter') await field('측정값').selectOption('3');
    await button(inspector, '완료').click();
    await inspector.waitFor({ state: 'detached' });
    const html = await tile.locator('.bi-plot svg').evaluate(svg => svg.outerHTML);
    assert.doesNotMatch(html, /NaN|Infinity|data-chart-error|fixture-private|protected|••••/i, kind);
    const readings = await labels(tile);
    const expected = paired ? (kind === 'heatmap' ? 32 : 8) : kind === 'histogram' ? 8 : 4;
    assert.equal(readings.length, expected, kind + ' ' + JSON.stringify(readings));
    if (!paired && !distribution) {
      for (const row of totals) assert.ok(readings.some(value =>
        value.split(' · ').slice(0, 2).join(' · ') === row.category + ' · ' + row.value), kind);
    }
    visited.add(kind);
    return readings;
  }
  for (const kind of ['bar', 'horizontal', 'line', 'area', 'lollipop', 'kpi', 'pie', 'donut', 'table', 'waterfall',
    'funnel', 'pareto', 'radar']) await configure(left, kind);
  await configure(right, 'treemap', '상품군별 매출 비중');
  const map = await configure(left, 'map', '거점별 매출');
  assert.ok(map.some(value => value.startsWith('(126.98, 37.57) · 286')));
  await capture('dashboard-map');
  const locations = db.prepare('SELECT longitude, latitude, SUM(amount) AS total, COUNT(*) AS n FROM sales GROUP BY longitude, latitude ORDER BY MIN(rowid)').all();
  assert.deepEqual(await csv(left, 'locations'), [
    '"longitude","latitude","합계 · amount","집계에 사용한 행","반올림"',
    ...locations.map(row => [row.longitude, row.latitude, row.total, row.n, '"아니요"'].join(',')),
  ]);
  await button(dashboard, '대시보드 저장').click();
  const save = role(page, 'dialog', '대시보드 저장');
  await save.getByLabel('대시보드 이름').fill('세계 판매');
  await save.getByLabel('다시 열 때').selectOption({ label: 'SQLite · sales' });
  await button(save, '저장').click();
  const version = dashboard.getByText('세계 판매 · v1', { exact: true });
  await version.waitFor();
  const [record] = await invoke('list_dashboards', { projectId: project.id });
  const saved = await invoke('read_dashboard', { projectId: project.id, id: record.id, revision: 1 });
  assert.deepEqual(saved.layout.charts.map(item => item.kind), ['map', 'treemap']);
  assert.doesNotMatch(JSON.stringify(saved), /longitude|latitude|amount|126\.98|protected|fixture-private/);
  const png = path.join(root, 'map-treemap.png');
  await button(dashboard, '대시보드 내보내기').click();
  const exporter = role(page, 'dialog', '대시보드 내보내기');
  await exporter.getByLabel('새 PNG 파일 경로').fill(png);
  await button(exporter, 'PNG 저장').click();
  await exporter.getByRole('status').filter({ hasText: 'PNG 저장 완료' }).waitFor();
  await button(exporter, '완료').click();
  await exporter.waitFor({ state: 'detached' });
  const bytes = fs.readFileSync(png);
  assert.equal(bytes.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  assert.equal(bytes.readUInt32BE(16), 2336);
  assert.equal(bytes.toString('ascii', bytes.length - 8, bytes.length - 4), 'IEND');

  await configure(left, 'bubble', '거점별 매출');
  const scatter = await configure(left, 'scatter', '거점별 판매 건수');
  assert.ok(scatter.includes('(126.98, 37.57) · 4'));
  const heat = await configure(right, 'heatmap', '상품군과 경도별 매출');
  assert.ok(heat.includes('(가전, 126.98) · 90'));
  await capture('dashboard-coordinates');
  await marks(left).first().press('Enter');
  await page.keyboard.press('Tab');
  assert.equal(await marks(left).nth(1).evaluate(node => node === document.activeElement), true);
  await page.keyboard.press('Shift+Enter');
  await dashboard.getByText('2개 그룹 선택', { exact: true }).waitFor();
  await marks(left).nth(4).click({ modifiers: ['Shift'] });
  await dashboard.getByText('5개 그룹 선택', { exact: true }).waitFor();
  await marks(left).nth(2).press('Shift+Space');
  await dashboard.getByText('3개 그룹 선택', { exact: true }).waitFor();
  assert.deepEqual(await marks(left).evaluateAll(nodes => nodes.map(node => node.getAttribute('aria-pressed') === 'true')),
    [true, true, true, false, false, false, false, false]);
  await button(left, '(126.98, 37.57) · 4').press('Enter');
  await button(left, '데이터 검증').click();
  const report = role(page, 'dialog', '데이터 검증');
  const detail = role(report, 'table', '집계 원본 행');
  await report.getByText('(126.98, 37.57) · 원본 4행', { exact: true }).waitFor();
  const seoul = await detail.locator('tbody tr').evaluateAll(rows =>
    rows.map(row => Number(row.querySelectorAll('td')[3].textContent)));
  assert.deepEqual(seoul.sort((a, b) => a - b), [42, 70, 84, 90]);
  assert.doesNotMatch(await report.evaluate(node => node.outerHTML), /fixture-private|protected/i);
  await button(report, '닫기').click();
  await report.waitFor({ state: 'detached' });
  await button(dashboard, '공통 필터로 적용').click();
  await dashboard.getByText('필터 결과 4행', { exact: true }).waitFor();
  assert.equal(await marks(right).count(), 4);
  await button(right, '차트 설정').click();
  await inspector.getByLabel('가로축').selectOption('1');
  await button(inspector, '완료').click();
  await button(right, '(126.98, 가전) · 90').press('Enter');
  await button(dashboard, '공통 필터로 적용').click();
  await dashboard.getByText('필터 결과 1행', { exact: true }).waitFor();
  const chips = dashboard.locator('.bi-chip');
  assert.equal(await chips.count(), 2);
  await chips.last().click();
  await dashboard.getByText('필터 결과 4행', { exact: true }).waitFor();
  await button(dashboard, '필터 모두 해제').click();

  await page.emulateMedia({ colorScheme: 'dark' });
  await page.waitForSelector('html[data-color-scheme="dark"]');
  await configure(right, 'range', '상품군별 매출 범위');
  const boxes = await configure(right, 'box', '상품군별 매출 분포');
  assert.match(boxes.find(value => value.startsWith('가전 · ')), /Q1 33 · 중앙값 45 · Q3 51\.75 .*이상치 1개/);
  const bins = await configure(left, 'histogram', '매출 구간별 빈도');
  const expected = db.prepare('SELECT MIN(7, (amount - 10) / 10) AS bucket, COUNT(*) AS n FROM sales GROUP BY 1').all();
  assert.deepEqual(bins.map(value => Number(value.split(' · ')[1].replace(/ 행$/, ''))),
    Array.from({ length: 8 }, (_, i) => expected.find(item => item.bucket === i)?.n ?? 0));
  await capture('dashboard-distributions');
  const boxCsv = await csv(right, 'box');
  assert.equal(boxCsv.length, 5);
  assert.ok(boxCsv.includes('"가전",45.375,18,33,45,51.75,90,18,54,1,8,"아니요"'));
  assert.deepEqual(await csv(left, 'histogram'), [
    '"구간 · amount","행 수"',
    ...Array.from({ length: 8 }, (_, i) => '"[' + (10 + i * 10) + ', ' + (20 + i * 10) + (i === 7 ? ']' : ')')
      + '",' + (expected.find(item => item.bucket === i)?.n ?? 0)),
  ]);
  await button(left, '[10, 20) · 2 행').press('Enter');
  await button(dashboard, '공통 필터로 적용').click();
  await dashboard.getByText('필터 결과 2행', { exact: true }).waitFor();
  await button(dashboard, '필터 모두 해제').click();
  await button(left, '차트 설정').click();
  await inspector.getByLabel('구간 수').selectOption('12');
  await button(inspector, '완료').click();
  const empty = (await labels(left)).find(value => value.endsWith(' · 0 행'));
  assert.ok(empty);
  await button(left, empty).press('Enter');
  await button(left, '데이터 검증').click();
  await report.getByText(empty.split(' · ')[0] + ' · 원본 0행', { exact: true }).waitFor();
  assert.equal(await detail.count(), 0);
  await button(report, '닫기').click();
  await button(dashboard, '저장한 대시보드').click();
  await button(role(page, 'dialog', '저장한 대시보드'), '현재 결과에 적용').click();
  await version.waitFor();
  assert.deepEqual(await labels(left), map);
  assert.equal(await marks(right).count(), 4);
  await button(dashboard, '닫기').click();
  await dashboard.waitFor({ state: 'detached' });
  assert.equal(visited.size, 21);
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
    const file = path.join(root, 'visuals.sqlite');
    assert.ok(!fs.existsSync(file));
    const db = new DatabaseSync(file);
    try { seed(db); await verify(page, invoke, file, db); }
    finally { db.close(); }
    console.log('21 chart types, SQLite totals, filters, empty bins, keyboard selection, save/restore, CSV and PNG passed.');
  } catch (error) {
    await page.screenshot({ path: path.join(root, 'visuals-failure.png') }).catch(() => {});
    throw error;
  } finally { await browser.close(); }
}
run().catch(error => { console.error(error); process.exitCode = 1; });
