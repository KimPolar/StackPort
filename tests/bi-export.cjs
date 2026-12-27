// SP-BI-013. Run against a fresh, isolated Windows app with STACKPORT_MASK_COLUMNS=["protected"].
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { crc32, inflateRawSync } = require('node:zlib');
const { chromium } = require(process.env.STACKPORT_PLAYWRIGHT_PATH || 'playwright');
const root = process.env.STACKPORT_TEST_ROOT;
const role = (scope, kind, name) => scope.getByRole(kind, { name, exact: true });
const button = (scope, name) => role(scope, 'button', name);
const secret = /fixture-private|protected|••••/i;
const categories = ['=1+1', '<script>alert(1)</script> & "제품"', '식품', '패션'];

function seed(db) {
  db.exec('CREATE TABLE sales(category TEXT, longitude REAL, latitude REAL, amount INTEGER, protected TEXT)');
  const insert = db.prepare('INSERT INTO sales VALUES (?, ?, ?, ?, ?)');
  for (const [lon, lat, amounts] of [
    [-122.42, 37.77, [54, 25, 49, 38]], [-74, 40.71, [51, 48, 60, 22]],
    [-46.63, -23.55, [18, 42, 10, 36]], [2.35, 48.86, [48, 59, 26, 40]],
    [28.04, -26.2, [24, 34, 39, 48]], [55.27, 25.2, [36, 53, 48, 72]],
    [126.98, 37.57, [90, 42, 70, 84]], [151.21, -33.87, [42, 36, 25, 59]],
  ]) {
    categories.forEach((name, i) => insert.run(name, lon, lat, amounts[i], 'fixture-private-' + lon));
  }
}

async function svgTitles(page, bytes, title) {
  const xml = bytes.toString('utf8');
  assert.doesNotMatch(xml, secret);
  assert.doesNotMatch(xml, /<!DOCTYPE|<!ENTITY|<\?xml-stylesheet|NaN|Infinity|data-chart-error/i);
  return page.evaluate(({ xml, title }) => {
    const doc = new DOMParser().parseFromString(xml, 'image/svg+xml');
    const svg = doc.documentElement;
    if (doc.querySelector('parsererror') || svg.localName !== 'svg' || !svg.hasAttribute('viewBox')) {
      throw new Error('Invalid standalone SVG for ' + title);
    }
    for (const node of doc.querySelectorAll('*')) {
      if (node.namespaceURI !== 'http://www.w3.org/2000/svg' ||
          !/^(svg|g|path|rect|line|circle|ellipse|polygon|polyline|text|tspan|title|desc)$/.test(node.localName)) {
        throw new Error('Unexpected SVG element ' + node.nodeName);
      }
      for (const attr of node.attributes) {
        if (/^(on|href$|src$|tabindex$)/i.test(attr.localName) ||
            /url\s*\(|@import|javascript:|expression\s*\(/i.test(attr.value)) {
          throw new Error('Unexpected SVG attribute ' + attr.name);
        }
      }
    }
    if (svg.querySelector('title')?.textContent !== title || !svg.querySelector('desc') ||
        !svg.querySelector('text') || !svg.querySelector('g :is(path, rect, line, circle, ellipse, polygon, polyline)')) {
      throw new Error('Missing chart title, text or vector shapes for ' + title);
    }
    return Array.from(svg.querySelectorAll('title'), node => node.textContent);
  }, { xml, title });
}

// Read only small, generated Office XML parts in memory. No files are extracted.
async function workbookRows(page, zip) {
  const end = zip.lastIndexOf(Buffer.from('PK\x05\x06'));
  assert.ok(end > 0);
  let pos = zip.readUInt32LE(end + 16);
  const parts = {};
  for (let i = 0; i < zip.readUInt16LE(end + 10); i++) {
    assert.equal(zip.readUInt32LE(pos), 0x02014b50);
    const nameLength = zip.readUInt16LE(pos + 28);
    const name = zip.toString('utf8', pos + 46, pos + 46 + nameLength);
    const method = zip.readUInt16LE(pos + 10);
    const offset = zip.readUInt32LE(pos + 42);
    assert.equal(zip.readUInt32LE(offset), 0x04034b50);
    const start = offset + 30 + zip.readUInt16LE(offset + 26) + zip.readUInt16LE(offset + 28);
    const data = zip.subarray(start, start + zip.readUInt32LE(pos + 20));
    assert.ok(method === 0 || method === 8);
    const bytes = method === 0 ? data : inflateRawSync(data, { maxOutputLength: 1024 * 1024 });
    assert.equal(crc32(bytes), zip.readUInt32LE(pos + 16));
    const xml = bytes.toString('utf8');
    assert.doesNotMatch(xml, secret);
    assert.doesNotMatch(xml, /TargetMode="External"|<f[ />]/i);
    parts[name] = xml;
    pos += 46 + nameLength + zip.readUInt16LE(pos + 30) + zip.readUInt16LE(pos + 32);
  }
  assert.ok(parts['[Content_Types].xml'] && parts['xl/workbook.xml'] && parts['xl/worksheets/sheet1.xml']);
  return page.evaluate(parts => {
    function parse(name) {
      const doc = new DOMParser().parseFromString(parts[name], 'application/xml');
      if (doc.querySelector('parsererror, f, hyperlink')) throw new Error('Invalid worksheet XML or active content in ' + name);
      return doc;
    }
    const shared = 'xl/sharedStrings.xml' in parts
      ? Array.from(parse('xl/sharedStrings.xml').querySelectorAll('si'), item => item.textContent) : [];
    const sheet = parse('xl/worksheets/sheet1.xml');
    return Array.from(sheet.querySelectorAll('sheetData > row'), row => Array.from(row.querySelectorAll('c'), cell => {
      const type = cell.getAttribute('t');
      if (type === 'inlineStr') return cell.querySelector('is').textContent;
      const value = cell.querySelector('v').textContent;
      if (type === 's') return shared[Number(value)];
      return !type || type === 'n' ? Number(value) : value;
    }));
  }, parts);
}

async function verify(page, invoke, filename, db) {
  const errors = [];
  page.on('pageerror', error => errors.push(String(error)));
  assert.ok((await invoke('column_mask_settings')).locked.includes('protected'));
  const project = await invoke('create_project', { name: '내보내기 검증' });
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
  const tiles = dashboard.locator('.bi-tile');
  const inspector = role(dashboard, 'region', '차트 설정');

  async function save(scope, format, name) {
    const action = scope === dashboard ? '대시보드 내보내기' : '차트 내보내기';
    const label = format.toUpperCase();
    const file = path.join(root, name + '.' + format);
    assert.ok(!fs.existsSync(file), file);
    await button(scope, action).click();
    const dialog = role(page, 'dialog', action);
    await role(dialog, 'combobox', '파일 형식').selectOption(format);
    await dialog.getByRole('textbox', { name: '새 ' + label + ' 파일 경로' }).fill(file);
    const narrow = format === 'svg' && name === 'seoul';
    if (narrow) await page.setViewportSize({ width: 360, height: 630 });
    if (narrow || format === 'pdf' || (format === 'xlsx' && name === 'map')) {
      await dialog.locator('.bi-export-preview img').evaluateAll(images => Promise.all(images.map(img => img.decode())));
      assert.equal(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth), true);
      assert.equal(await dialog.locator('img').count(), scope === dashboard ? await tiles.count() : 1);
      const screenshot = narrow ? 'export-narrow-dark' : format === 'pdf' ? 'export-dialog' : 'export-workbook';
      await dialog.screenshot({ path: path.join(root, screenshot + '.png') });
    }
    await button(dialog, label + ' 저장').click();
    const status = dialog.getByRole('status').filter({ hasText: label + ' 저장 완료' });
    await status.or(dialog.getByRole('alert')).first().waitFor({ timeout: 60_000 });
    assert.ok(await status.isVisible(), await dialog.innerText());
    await button(dialog, '완료').click();
    await dialog.waitFor({ state: 'detached' });
    if (narrow) await page.setViewportSize({ width: 1450, height: 930 });
    return fs.readFileSync(file);
  }

  async function configure(index, kind, title) {
    const tile = tiles.nth(index);
    if (index === await tiles.count()) await button(dashboard, '차트 추가').click();
    else await button(tile, '차트 설정').click();
    const field = name => inspector.getByLabel(name);
    await field('차트 종류').selectOption(kind);
    await field('제목').fill(title);
    if (['map', 'bubble', 'scatter', 'heatmap'].includes(kind)) {
      const x = field(kind === 'map' ? '경도' : '가로축');
      const y = field(kind === 'map' ? '위도' : '세로축');
      const [a, b] = kind === 'heatmap' ? ['0', '1'] : ['1', '2'];
      if (await y.inputValue() === a) await y.selectOption('3');
      await x.selectOption(a);
      await y.selectOption(b);
    } else if (kind !== 'histogram') await field('그룹 기준').selectOption('0');
    if (!['box', 'range', 'histogram', 'scatter'].includes(kind)) await field('집계 방식').selectOption('sum');
    if (kind !== 'scatter') await field('측정값').selectOption('3');
    if (kind === 'bar' || kind === 'box') await field('정렬').selectOption('source');
    await button(inspector, '완료').click();
    await inspector.waitFor({ state: 'detached' });
    assert.equal(await tile.getAttribute('aria-label'), title);
    return svgTitles(page, await save(tile, 'svg', kind), title);
  }

  // Reuse one tile to cover the other kinds before composing the two PDF pages.
  for (const kind of ['horizontal', 'lollipop', 'table', 'kpi', 'line', 'area', 'waterfall', 'pareto',
    'funnel', 'pie', 'donut', 'radar', 'range', 'scatter', 'bubble']) {
    await configure(0, kind, '상품군 분석 · ' + kind);
  }
  const barTitle = '상품군별 매출';
  const titles = await configure(0, 'bar', barTitle);
  const totals = db.prepare('SELECT category, SUM(amount) AS total FROM sales GROUP BY category').all();
  for (const { category, total } of totals) assert.ok(titles.includes(category + ' · ' + total), category);
  await configure(1, 'map', '거점별 매출');
  await configure(2, 'box', '상품군별 매출 분포');
  await configure(3, 'treemap', '상품군별 매출 비중');
  await configure(4, 'heatmap', '상품군과 경도별 매출');
  await configure(5, 'histogram', '매출 구간별 빈도');
  assert.equal(await tiles.count(), 6);
  assert.doesNotMatch(await dashboard.innerText(), secret);

  const pdf = (await save(dashboard, 'pdf', 'dashboard')).toString('latin1');
  assert.match(pdf, /^%PDF-/);
  assert.match(pdf, /%%EOF\s*$/);
  assert.equal(pdf.match(/\/Type\s*\/Page\b/g)?.length, 2);
  const sizes = [...pdf.matchAll(/\/MediaBox\s*\[\s*0\s+0\s+([\d.]+)\s+([\d.]+)\s*\]/g)];
  assert.ok(sizes.length && sizes.every(([, width, height]) =>
    Math.abs(width - 842) < 2 && Math.abs(height - 595) < 2), 'Expected A4 landscape pages');
  const png = await save(dashboard, 'png', 'dashboard');
  assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  assert.equal(png.readUInt32BE(16), 2336);
  assert.equal(png.readUInt32BE(20), 2256);

  const bar = tiles.nth(0), map = tiles.nth(1), box = tiles.nth(2);
  const locations = db.prepare('SELECT longitude, latitude, SUM(amount) AS total, COUNT(*) AS n FROM sales GROUP BY longitude, latitude ORDER BY MIN(rowid)').all();
  const mapRows = await workbookRows(page, await save(map, 'xlsx', 'map'));
  assert.deepEqual(mapRows, [
    ['longitude', 'latitude', '합계 · amount', '집계에 사용한 행', '반올림'],
    ...locations.map(row => [row.longitude, row.latitude, row.total, row.n, '아니요']),
  ]);
  const boxes = await workbookRows(page, await save(box, 'xlsx', 'box'));
  assert.equal(boxes.length, 5);
  assert.deepEqual(boxes[1], ['=1+1', 45.375, 18, 33, 45, 51.75, 90, 18, 54, 1, 8, '아니요']);
  assert.equal(boxes[2][0], categories[1]);

  await button(map, '(126.98, 37.57) · 286').press('Enter');
  await button(dashboard, '공통 필터로 적용').click();
  await dashboard.getByText('필터 결과 4행', { exact: true }).waitFor();
  const filtered = db.prepare('SELECT category, SUM(amount) AS total, COUNT(*) AS n FROM sales WHERE longitude = 126.98 AND latitude = 37.57 GROUP BY category ORDER BY MIN(rowid)').all();
  assert.equal(filtered.length, 4);
  const header = ['category', '합계 · amount', '집계에 사용한 행', '반올림'];
  assert.deepEqual(await workbookRows(page, await save(bar, 'xlsx', 'seoul')), [
    header, ...filtered.map(row => [row.category, row.total, row.n, '아니요']),
  ]);
  const csv = (await save(bar, 'csv', 'seoul')).toString('utf8').replace(/^\uFEFF/, '');
  assert.doesNotMatch(csv, secret);
  assert.deepEqual(csv.trimEnd().split(/\r?\n/), [
    '"' + header.join('","') + '"',
    ...filtered.map(({ category, total, n }) => {
      const safe = category.startsWith('=') ? "'" + category : category;
      return '"' + safe.replaceAll('"', '""') + '",' + total + ',' + n + ',"아니요"';
    }),
  ]);
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.waitForSelector('html[data-color-scheme="dark"]');
  const seoul = await svgTitles(page, await save(bar, 'svg', 'seoul'), barTitle);
  for (const { category, total } of filtered) assert.ok(seoul.includes(category + ' · ' + total), category);
  for (const { category, total } of totals) assert.ok(!seoul.includes(category + ' · ' + total), category);
  const image = await save(bar, 'png', 'seoul');
  assert.equal(image.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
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
    const file = path.join(root, 'export.sqlite');
    assert.ok(!fs.existsSync(file));
    const db = new DatabaseSync(file);
    try { seed(db); await verify(page, invoke, file, db); }
    finally { db.close(); }
    console.log('21 standalone SVG charts, two-page PDF, PNG, typed XLSX and filtered totals passed.');
  } catch (error) {
    await page.screenshot({ path: path.join(root, 'export-failure.png') }).catch(() => {});
    throw error;
  } finally { await browser.close(); }
}
run().catch(error => { console.error(error); process.exitCode = 1; });
