// SP-BI-004. Fresh Windows WebView2 instance with STACKPORT_MASK_COLUMNS=["protected"].
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { chromium } = require(process.env.STACKPORT_PLAYWRIGHT_PATH || 'playwright');
const root = process.env.STACKPORT_TEST_ROOT;
const role = (scope, kind, name) => scope.getByRole(kind, { name, exact: true });
const button = (scope, name) => role(scope, 'button', name);
const dialog = (page, name) => role(page, 'dialog', name);
const secret = /protected|fixture-private|••••/i;
const desktop = { width: 1450, height: 930 };
const marks = tile => tile.locator('.bi-plot svg g[role="button"]');
const names = tile => marks(tile).evaluateAll(nodes => nodes.map(node => node.getAttribute('aria-label')));

function seed(db) {
  db.exec('CREATE TABLE sales(branch TEXT, quantity INTEGER, revenue INTEGER, protected TEXT)');
  const insert = db.prepare('INSERT INTO sales VALUES (?, ?, ?, ?)');
  for (const [branch, values] of [['수원', [28, 25, 12]], ['울산', [24, 16]], ['인천', [21]], ['광주', [4, 5, 6, 2]]]) {
    values.forEach((value, i) => insert.run(branch, i + 1, value, 'fixture-private-' + branch));
  }
  return db.prepare('SELECT branch, SUM(revenue) AS total, COUNT(*) AS n FROM sales GROUP BY branch ORDER BY total DESC').all();
}

async function svgTitles(page, tile, name) {
  const file = path.join(root, name + '.svg');
  assert.ok(!fs.existsSync(file));
  await button(tile, '차트 내보내기').click();
  const exporter = dialog(page, '차트 내보내기');
  await exporter.getByLabel('파일 형식').selectOption('svg');
  await exporter.getByLabel('새 SVG 파일 경로').fill(file);
  await button(exporter, 'SVG 저장').click();
  const status = exporter.getByRole('status').filter({ hasText: 'SVG 저장 완료' });
  await status.or(exporter.getByRole('alert')).first().waitFor();
  assert.ok(await status.isVisible(), await exporter.innerText());
  await button(exporter, '완료').click();
  await exporter.waitFor({ state: 'detached' });
  const xml = fs.readFileSync(file, 'utf8');
  assert.doesNotMatch(xml, secret);
  assert.doesNotMatch(xml, /data-(legend|grid|tooltip|tip|outlier)|aria-pressed|<script|<foreignObject/i);
  return page.evaluate(xml => {
    const doc = new DOMParser().parseFromString(xml, 'image/svg+xml');
    if (doc.querySelector('parsererror') || !doc.querySelector('svg > title')) throw Error('Invalid SVG');
    return Array.from(doc.querySelectorAll('title'), node => node.textContent);
  }, xml);
}

async function assertSide(tile, left) {
  const fraction = await tile.locator('.bi-plot svg').evaluate(svg => {
    const boxes = Array.from(svg.querySelectorAll('[data-legend]'), el => el.getBoundingClientRect());
    const bounds = svg.getBoundingClientRect();
    const x = (Math.min(...boxes.map(b => b.left)) + Math.max(...boxes.map(b => b.right))) / 2;
    return (x - bounds.left) / bounds.width;
  });
  assert.ok(fraction > 0 && fraction < 1, 'Legend must be inside the drawing');
  assert.equal(fraction < 0.5, left, 'Wrong legend position');
}

async function verify(page, invoke, file, db) {
  const errors = [];
  page.on('pageerror', error => errors.push(String(error)));
  assert.ok((await invoke('column_mask_settings')).locked.includes('protected'));
  const totals = seed(db);
  const { id: projectId } = await invoke('create_project', { name: '차트 설정 검증' });
  await invoke('create_sqlite_profile', { projectId, name: '매장 실적', path: file, environment: 'DEV' });
  await page.reload();
  await page.getByLabel('프로젝트', { exact: true }).selectOption(projectId);
  const explorer = role(page, 'complementary', '작업 공간 탐색기');
  await button(explorer, '매장 실적 DEV').click();
  await button(explorer, 'sales').click();
  await button(page, '대시보드').click();
  const board = dialog(page, '결과 대시보드');
  await button(board, '전체 조회').click();
  await board.getByText('전체 조회 · 10행', { exact: true }).waitFor();
  const tiles = board.locator('.bi-tile');
  const bar = tiles.nth(0), donut = tiles.nth(1), tree = tiles.nth(2);
  const inspector = role(board, 'region', '차트 설정');
  const field = name => role(inspector, 'combobox', name);
  const kind = field('차트 종류'), legend = field('범례'), tip = field('툴팁');
  const grid = role(inspector, 'checkbox', '격자선 표시');
  const tooltip = page.getByRole('tooltip');
  const capture = name => page.screenshot({ path: path.join(root, 'style-' + name + '.png') });
  const edit = tile => button(tile, '차트 설정').click();
  async function apply() {
    await button(inspector, '완료').click();
    await inspector.waitFor({ state: 'detached' });
  }
  const options = select => select.locator('option').evaluateAll(items => items.map(item => item.value));
  const label = row => row.branch + ' · ' + row.total;
  function checkRows(text, row) {
    assert.ok(text.includes(row.branch) && text.includes(String(row.total)), text);
    assert.match(text, new RegExp('집계 행[^0-9]*' + row.n + '(?![0-9])'));
    assert.doesNotMatch(text, secret);
  }
  async function checkTooltip(index) {
    await tooltip.waitFor();
    checkRows(await tooltip.innerText(), totals[index]);
    assert.ok(await tooltip.evaluate(el => {
      const box = el.getBoundingClientRect();
      return box.left >= 0 && box.top >= 0 && box.right <= innerWidth && box.bottom <= innerHeight;
    }));
  }

  // The inferred first chart uses SUM(revenue). Display options must not change its values.
  assert.equal(await tiles.count(), 2);
  assert.deepEqual(await names(bar), totals.map(label));
  const original = await svgTitles(page, bar, 'default');
  for (const row of totals) assert.ok(original.includes(label(row)));
  await edit(bar);
  assert.deepEqual(await options(tip), ['default', 'rows', 'off']);
  assert.equal(await tip.inputValue(), 'default');
  assert.equal(await grid.isChecked(), true);
  assert.equal(await legend.count(), 0);
  await grid.uncheck();
  await kind.selectOption('pie');
  assert.equal(await grid.count(), 0);
  await legend.selectOption('left');
  await kind.selectOption('bar');
  assert.equal(await grid.isChecked(), true);
  await kind.selectOption('pie');
  assert.equal(await legend.inputValue(), 'default');

  // Cover every family with the same masked input. Compare mark identities
  // before and after hiding the legend and nonzero grid lines.
  const side = ['pie', 'donut', 'treemap'];
  const keys = [...side, 'pareto', 'waterfall', 'box', 'range', 'heatmap'];
  const lines = ['bar', 'horizontal', 'lollipop', 'line', 'area', 'pareto', 'waterfall', 'scatter',
    'bubble', 'histogram', 'box', 'range', 'radar'];
  for (const type of new Set([...keys, ...lines, 'map', 'kpi', 'table', 'funnel'])) {
    await kind.selectOption(type);
    const before = await names(bar);
    assert.ok(before.length, type);
    assert.equal(await tip.inputValue(), 'default');
    assert.equal(await legend.count(), Number(keys.includes(type)), type);
    assert.equal(await grid.count(), Number(lines.includes(type)), type);
    if (keys.includes(type)) {
      assert.deepEqual(await options(legend), side.includes(type) ? ['default', 'left', 'hidden'] : ['default', 'hidden']);
      assert.ok(await bar.locator('[data-legend]').count(), type);
      if (side.includes(type)) {
        await assertSide(bar, false);
        await legend.selectOption('left');
        await assertSide(bar, true);
      }
      await legend.selectOption('hidden');
      assert.equal(await bar.locator('[data-legend]').count(), 0, type);
    }
    if (lines.includes(type)) {
      assert.ok(await bar.locator('[data-grid]').count(), type);
      await grid.uncheck();
      assert.equal(await bar.locator('[data-grid]').count(), 0, type);
    }
    assert.deepEqual(await names(bar), before, type);
    if (keys.includes(type)) await legend.selectOption('default');
    if (lines.includes(type)) await grid.check();
  }

  async function style(type, title, tooltipMode, legendMode) {
    await kind.selectOption(type);
    await role(inspector, 'textbox', '제목').fill(title);
    await field('그룹 기준').selectOption('0');
    await field('집계 방식').selectOption('sum');
    await field('측정값').selectOption('2');
    await field('정렬').selectOption('desc');
    await tip.selectOption(tooltipMode);
    if (legendMode) await legend.selectOption(legendMode);
    else await grid.uncheck();
    await apply();
  }
  await style('bar', '지점별 매출', 'rows');
  await edit(donut);
  await style('donut', '판매 비중', 'off', 'left');
  await button(board, '차트 추가').click();
  await style('treemap', '지점별 구성', 'rows', 'hidden');
  await assertSide(donut, true);
  await bar.scrollIntoViewIfNeeded();
  assert.ok(await tiles.evaluateAll(nodes => nodes.every(node => node.scrollHeight <= node.clientHeight + 1)),
    'Every header, plot and footer must fit inside its tile');
  await marks(bar).first().hover();
  await checkTooltip(0);
  await capture('hover');
  await page.mouse.move(1, 1);
  await tooltip.waitFor({ state: 'hidden' });
  await marks(bar).first().focus();
  await page.keyboard.press('Tab');
  await checkTooltip(1);
  await page.keyboard.press('Escape');
  await tooltip.waitFor({ state: 'hidden' });
  assert.ok(await board.isVisible());
  assert.equal(await page.getByRole('alertdialog').count(), 0);
  assert.equal(await marks(bar).nth(1).evaluate(node => node === document.activeElement), true);
  await marks(donut).first().focus();
  await page.keyboard.press('Tab');
  assert.equal(await marks(donut).nth(1).evaluate(node => node === document.activeElement), true);
  assert.equal(await tooltip.count(), 0);
  for (const row of totals) assert.ok((await names(donut)).some(name => name.startsWith(label(row))));
  await capture('legends');

  const title = '월간 실적 보고';
  await button(board, '대시보드 저장').click();
  const save = dialog(page, '대시보드 저장');
  await save.getByLabel('대시보드 이름').fill(title);
  await save.getByLabel('다시 열 때').selectOption({ label: 'SQLite · sales' });
  await button(save, '저장').click();
  await board.getByText(title + ' · v1', { exact: true }).waitFor();
  const [record] = await invoke('list_dashboards', { projectId });
  const saved = await invoke('read_dashboard', { projectId, id: record.id, revision: 1 });
  assert.deepEqual(saved.layout.charts.map(({ kind, tooltip, grid, legend }) => [kind, tooltip, grid, legend]), [
    ['bar', 'rows', false, undefined], ['donut', 'off', undefined, 'left'], ['treemap', 'rows', undefined, 'hidden'],
  ]);
  const json = JSON.stringify(saved);
  assert.doesNotMatch(json, secret);
  assert.doesNotMatch(json, /branch|quantity|revenue|SELECT|\.sqlite/i);
  for (const { branch } of totals) assert.ok(!json.includes(branch));
  await button(board, '닫기').click();
  await board.waitFor({ state: 'detached' });
  await page.reload();
  await page.getByLabel('프로젝트', { exact: true }).selectOption(projectId);
  await button(explorer, '저장한 대시보드').click();
  const library = dialog(page, '저장한 대시보드');
  await button(library, title).click();
  await button(library, '원본 확인').click();
  await button(dialog(page, '대시보드 원본 확인'), '조회 후 열기').click();
  await board.getByText(title + ' · v1', { exact: true }).waitFor();
  await assertSide(donut, true);
  assert.equal(await bar.locator('[data-grid]').count(), 0);
  assert.equal(await tree.locator('[data-legend]').count(), 0);
  assert.equal(await marks(tree).count(), totals.length);
  for (const [tile, mode, position] of [[bar, 'rows'], [donut, 'off', 'left'], [tree, 'rows', 'hidden']]) {
    await edit(tile);
    assert.equal(await tip.inputValue(), mode);
    if (position) assert.equal(await legend.inputValue(), position);
    else assert.equal(await grid.isChecked(), false);
    await apply();
    const titles = await svgTitles(page, tile, position || 'rows');
    for (const row of totals) {
      const entry = titles.find(text => text.includes(row.branch));
      if (mode === 'off') assert.equal(entry, undefined);
      else checkRows(entry, row);
    }
  }
  // The app theme and SVG canvas must change in the same render, even
  // before a resize or an inspector action triggers another update.
  for (const colorScheme of ['dark', 'light', 'dark']) {
    await page.emulateMedia({ colorScheme });
    await page.waitForSelector('html[data-color-scheme="' + colorScheme + '"]');
    assert.equal(await tiles.evaluateAll(nodes => nodes.every(tile =>
      getComputedStyle(tile.querySelector('.bi-plot svg > rect')).fill === getComputedStyle(tile).backgroundColor
    )), true, 'Chart and card must use the same ' + colorScheme + ' background');
  }
  await page.setViewportSize({ width: 450, height: 780 });
  await board.evaluate(el => { el.scrollTop = 0; });
  await marks(bar).first().focus();
  await page.keyboard.press('Tab');
  await checkTooltip(1);
  await capture('narrow-dark');
  await edit(donut);
  await legend.scrollIntoViewIfNeeded();
  assert.ok(await board.evaluate(el => el.scrollWidth <= el.clientWidth));
  assert.ok(await inspector.evaluate(el => el.scrollWidth <= el.clientWidth));
  await capture('inspector-dark');
  await legend.selectOption('hidden');
  await tip.selectOption('rows');
  await apply();
  await donut.scrollIntoViewIfNeeded();
  await capture('direct-dark');
  const direct = await svgTitles(page, donut, 'direct');
  for (const row of totals) checkRows(direct.find(text => text.includes(row.branch)), row);
  await edit(donut);
  await legend.selectOption('left');
  await tip.selectOption('off');
  await apply();
  assert.doesNotMatch(await board.evaluate(el => el.outerHTML), secret);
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
    const file = path.join(root, 'style.sqlite');
    assert.ok(!fs.existsSync(file));
    const db = new DatabaseSync(file);
    try { await verify(page, invoke, file, db); }
    finally { db.close(); }
    console.log('SQLite chart style controls, mark identities, pointer and keyboard tips, SVG and save/restore passed.');
  } catch (error) {
    await page.screenshot({ path: path.join(root, 'style-failure.png') }).catch(() => {});
    throw error;
  } finally { await browser.close(); }
}

run().catch(error => { console.error(error); process.exitCode = 1; });
