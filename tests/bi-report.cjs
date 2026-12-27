// SP-BI-013/015 + SP-AT-020. Run only in an isolated Windows WebView2
// workspace with STACKPORT_MASK_COLUMNS=["protected"].
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { chromium } = require(process.env.STACKPORT_PLAYWRIGHT_PATH || 'playwright');
const root = process.env.STACKPORT_TEST_ROOT;
const desktop = { width: 1450, height: 930 };
const role = (scope, kind, name) => scope.getByRole(kind, { name, exact: true });
const button = (scope, name) => role(scope, 'button', name);
const closed = dialog => dialog.waitFor({ state: 'detached' });
const secret = /fixture-private|protected|••••/i;
const dashboard = '분기 영업 실적';
const overview = '매출 개요', orders = '주문 현황', expenses = '비용과 환불';
const sheets = [
  [overview, [['채널별 매출액', 'revenue', 'horizontal'], ['채널별 판매 수량', 'units', 'bar']]],
  [orders, [['출고 건수', 'deliveries', 'kpi']]],
  [expenses, [
    ['상품 원가', 'cost', 'bar'], ['포장 비용', 'packaging', 'line'], ['운송 비용', 'shipping', 'horizontal'],
    ['할인 금액', 'discount', 'donut'], ['환불 차감액', 'refunds', 'bar'],
  ]],
];

function seed(db) {
  db.exec('CREATE TABLE sales(region TEXT, channel TEXT, units INTEGER, deliveries INTEGER, ' +
    'cost INTEGER, packaging INTEGER, shipping INTEGER, discount INTEGER, refunds INTEGER, revenue INTEGER, protected TEXT)');
  const insert = db.prepare('INSERT INTO sales VALUES (?,?,?,?,?,?,?,?,?,?,?)');
  for (const [i, region] of ['서울', '부산'].entries()) {
    for (const [j, channel] of ['온라인', '직영점', '대리점'].entries()) {
      const n = i * 3 + j;
      insert.run(region, channel, 81 + n, 23 + n, 3700 + n * 15, 149 + n * 9, 291 + n * 5,
        518 + n * 4, -313 - n * 12, 9600 + n * 75, 'fixture-private-' + region);
    }
  }
}

// Produce independent, ordered SQL expectations alongside the generated PDFs
// so a text extractor can check content per physical sheet, including the
// second half of a dashboard tab containing more than four charts.
function expected(db, names) {
  const rows = db.prepare("SELECT COUNT(*) AS n FROM sales WHERE region='서울'").get().n;
  const pages = [];
  for (const [name, charts] of sheets) {
    if (!names.includes(name)) continue;
    for (let start = 0; start < charts.length; start += 4) {
      const items = charts.slice(start, start + 4).map(([title, key]) => ({
        title, total: db.prepare("SELECT SUM(" + key + ") AS value FROM sales WHERE region='서울'").get().value,
      }));
      pages.push({ name, charts: items });
    }
  }
  return { dashboard, rows, pages };
}

function checkPdf(file, count) {
  const data = fs.readFileSync(file).toString('latin1');
  assert.match(data, /^%PDF-/);
  assert.match(data, /%%EOF\s*$/);
  assert.doesNotMatch(data, secret);
  assert.equal(data.match(/\/Type\s*\/Page\b/g)?.length, count);
  const sizes = [...data.matchAll(/\/MediaBox\s*\[\s*0\s+0\s+([\d.]+)\s+([\d.]+)\s*\]/g)];
  assert.ok(sizes.length && sizes.every(([, w, h]) => Math.abs(w - 842) < 2 && Math.abs(h - 595) < 2),
    'Expected landscape A4 pages');
}

async function verify(page, invoke, db, file) {
  assert.ok((await invoke('column_mask_settings')).locked.includes('protected'));
  const { id: projectId } = await invoke('create_project', { name: '영업 기획' });
  await invoke('create_sqlite_profile', { projectId, name: '매출 분석', path: file, environment: 'DEV' });
  await page.reload();
  await page.getByLabel('프로젝트', { exact: true }).selectOption(projectId);
  const explorer = role(page, 'complementary', '작업 공간 탐색기');
  await button(explorer, '매출 분석 DEV').click();
  await button(explorer, 'sales').click();
  await button(page, '대시보드').click();
  const board = role(page, 'dialog', '결과 대시보드');
  const tiles = board.locator('.bi-tile');
  const inspector = role(board, 'region', '차트 설정');
  const active = name => board.getByRole('tab', { name, exact: true, selected: true }).waitFor();
  const action = name => button(board, name).click();
  async function configure(i, [title, measure, kind]) {
    if (i === await tiles.count()) await action('차트 추가');
    else await button(tiles.nth(i), '차트 설정').click();
    await inspector.getByLabel('제목').fill(title);
    await inspector.getByLabel('차트 종류').selectOption(kind);
    await inspector.getByLabel('그룹 기준').selectOption({ label: 'channel' });
    await inspector.getByLabel('집계 방식').selectOption('sum');
    await inspector.getByLabel('측정값').selectOption({ label: measure });
    assert.doesNotMatch(await inspector.evaluate(el => el.outerHTML), secret);
    await button(inspector, '완료').click();
    await closed(inspector);
  }
  await action('전체 조회');
  await board.getByText('전체 조회 · 6행', { exact: true }).waitFor();
  for (const [name, charts] of sheets) {
    const first = name === overview;
    const command = first ? '페이지 관리' : '페이지 추가';
    await action(command);
    const edit = role(page, 'dialog', command);
    await edit.getByLabel('페이지 이름').fill(name);
    await button(edit, first ? '이름 변경' : '추가').click();
    await closed(edit);
    await active(name);
    for (const [index, chart] of charts.entries()) await configure(index, chart);
    assert.equal(await tiles.count(), charts.length);
  }
  await role(board, 'tab', orders).click();
  await action('공통 필터');
  const filter = role(board, 'group', '공통 필터 설정');
  await filter.getByLabel('필터 값 검색').fill('서울');
  await button(filter, '적용').click();
  await closed(filter);
  await action('대시보드 저장');
  const save = role(page, 'dialog', '대시보드 저장');
  await save.getByLabel('대시보드 이름').fill(dashboard);
  await button(save, '저장').click();
  await closed(save);
  const dialog = role(page, 'dialog', '대시보드 내보내기');
  const format = role(dialog, 'combobox', '파일 형식');
  const range = role(dialog, 'combobox', '페이지 범위');
  const checkbox = name => role(dialog, 'checkbox', name);
  const pathField = role(dialog, 'textbox', '새 PDF 파일 경로');
  const savePdf = button(dialog, 'PDF 저장');
  const output = {};
  async function open() {
    await active(orders);
    const { rows, pages } = expected(db, [orders]);
    await board.getByText('필터 결과 ' + rows + '행', { exact: true }).waitFor();
    assert.equal(await tiles.locator('footer strong').getAttribute('title'), String(pages[0].charts[0].total));
    await action('대시보드 내보내기');
    assert.equal(await format.inputValue(), 'png');
    await format.selectOption('pdf');
    assert.equal(await range.inputValue(), 'current');
  }
  async function capture(name) {
    await dialog.locator('.bi-export-preview img').evaluateAll(images => Promise.all(images.map(img => img.decode())));
    assert.ok(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth));
    await dialog.screenshot({ path: path.join(root, name + '.png') });
  }
  async function exportPdf(stem, snapshot, tab = orders) {
    const name = 'report-' + stem + '.pdf';
    const destination = path.join(root, name);
    assert.ok(!fs.existsSync(destination));
    await dialog.getByText('A4 가로 ' + snapshot.pages.length + '쪽').first().waitFor();
    assert.doesNotMatch(await dialog.evaluate(el => el.outerHTML), secret);
    await pathField.fill(destination);
    await savePdf.click();
    const success = dialog.getByRole('status').filter({ hasText: 'PDF 저장 완료' });
    await success.or(dialog.getByRole('alert')).first().waitFor({ timeout: 60_000 });
    assert.ok(await success.isVisible(), await dialog.innerText());
    await button(dialog, '완료').click();
    await closed(dialog);
    await active(tab);
    checkPdf(destination, snapshot.pages.length);
    output[name] = snapshot;
  }

  await open();
  await exportPdf('current', expected(db, [orders]));
  await open();
  await pathField.fill(path.join(root, 'current-only.pdf'));
  await range.selectOption('all');
  assert.equal(await pathField.inputValue(), '');
  await capture('report-all');
  // Use a DOM observer to click Cancel immediately, even on machines that
  // stage all eight charts in less time than a CDP round trip.
  const cancelled = path.join(root, 'cancelled.pdf');
  await pathField.fill(cancelled);
  await dialog.evaluate(el => {
    const observer = new MutationObserver(() => {
      const cancel = Array.from(el.querySelectorAll('button')).find(b => b.textContent === '준비 취소');
      if (!cancel || cancel.disabled) return;
      observer.disconnect();
      cancel.click();
      el.dataset.cancelClicked = 'true';
    });
    observer.observe(el, { subtree: true, childList: true, characterData: true, attributes: true });
  });
  await savePdf.click();
  await page.waitForFunction(() => !!document.querySelector('dialog[data-cancel-clicked="true"]'));
  await page.waitForFunction(() => !!document.querySelector('dialog[data-cancel-clicked="true"] button.primary:enabled'));
  assert.equal(await pathField.inputValue(), cancelled);
  assert.ok(!fs.existsSync(cancelled));
  const all = expected(db, [overview, orders, expenses]);
  // A write to the source after opening the dialog must not affect any
  // report pages, even those not mounted when opening the export dialog.
  db.exec("INSERT INTO sales VALUES ('서울','온라인',19,11,1130,74,121,277,-184,5999,'fixture-private-new')");
  await exportPdf('all', all);
  await board.getByText('필터 결과 3행', { exact: true }).waitFor();
  await action('새로고침');
  await board.getByText('전체 조회 · 7행', { exact: true }).waitFor();
  await open();
  await range.selectOption('selected');
  assert.ok(await checkbox(orders).isChecked());
  await checkbox(orders).uncheck();
  await pathField.fill(path.join(root, 'empty.pdf'));
  assert.ok(await savePdf.isDisabled());
  // Intentionally select pages against tab order, excluding the active tab.
  await checkbox(expenses).check();
  await checkbox(overview).check();
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.waitForSelector('html[data-color-scheme="dark"]');
  await page.setViewportSize({ width: 390, height: 720 });
  await capture('report-selected-dark');
  await exportPdf('selected', expected(db, [overview, expenses]));
  await page.setViewportSize(desktop);
  await page.emulateMedia({ colorScheme: 'light' });
  await page.waitForSelector('html[data-color-scheme="light"]');

  // A negative donut on a hidden page must prevent publishing the entire
  // document. Retry the valid subset in the same dialog.
  await role(board, 'tab', expenses).click();
  const invalid = '환불 차감액';
  await configure(4, [invalid, 'refunds', 'donut']);
  await tiles.last().locator('svg[data-chart-error]').waitFor();
  await role(board, 'tab', orders).click();
  await open();
  await range.selectOption('all');
  const blocked = path.join(root, 'blocked.pdf');
  await pathField.fill(blocked);
  await savePdf.click();
  await dialog.getByRole('alert').filter({ hasText: expenses }).filter({ hasText: invalid }).waitFor();
  assert.ok(!fs.existsSync(blocked));
  await capture('report-error');
  await range.selectOption('selected');
  assert.equal(await pathField.inputValue(), '');
  await checkbox(expenses).uncheck();
  await checkbox(overview).check();
  await checkbox(orders).check();
  await exportPdf('retry', expected(db, [overview, orders]));
  assert.ok(!fs.existsSync(blocked));
  await role(board, 'tab', expenses).click();
  await action('대시보드 내보내기');
  await format.selectOption('pdf');
  await range.selectOption('selected');
  await dialog.getByRole('alert').filter({ hasText: expenses }).filter({ hasText: invalid }).waitFor();
  await checkbox(expenses).uncheck();
  await checkbox(orders).check();
  await pathField.fill(blocked);
  assert.equal(await dialog.getByRole('alert').count(), 0);
  assert.ok(await savePdf.isEnabled());
  await button(dialog, '취소').click();
  await closed(dialog);
  assert.ok(!fs.existsSync(blocked));
  const fullName = '기획 <영업 & 물류> 분기별 실적 보고와 비용 관리 부서별 주문 분석표';
  assert.equal(fullName.length, 40);
  await action('페이지 추가');
  const add = role(page, 'dialog', '페이지 추가');
  await add.getByLabel('페이지 이름').fill(fullName);
  await button(add, '추가').click();
  await closed(add);
  await active(fullName);
  const trio = [sheets[0][1][0], sheets[0][1][1], sheets[1][1][0]];
  for (const [i, item] of trio.entries()) await configure(i, item);
  await action('대시보드 내보내기');
  await format.selectOption('pdf');
  const snapshot = expected(db, [overview, orders]);
  snapshot.pages = [{ name: fullName, charts: snapshot.pages.flatMap(page => page.charts) }];
  await exportPdf('long', snapshot, fullName);
  // Stress the complete native pipeline at its supported 8 × 6 limit.
  const manage = role(page, 'dialog', '페이지 관리');
  for (const [name] of sheets) {
    await role(board, 'tab', name).click();
    await action('페이지 관리');
    await button(manage, '페이지 삭제').click();
    await button(manage, '삭제 확인').click();
    await closed(manage);
  }
  await active(fullName);
  for (let i = 0; i < 3; i++) await configure(i + 3, sheets[2][1][i]);
  const amounts = expected(db, [overview, orders, expenses]).pages.flatMap(page => page.charts).slice(0, 6);
  const max = { dashboard, rows: snapshot.rows, pages: [] };
  for (let i = 1; i <= 8; i++) {
    if (i > 1) {
      await action('페이지 관리');
      await button(manage, '페이지 복제').click();
      await closed(manage);
    }
    const name = '영업 보고서 ' + i;
    await action('페이지 관리');
    await manage.getByLabel('페이지 이름').fill(name);
    await button(manage, '이름 변경').click();
    await closed(manage);
    await active(name);
    max.pages.push({ name, charts: amounts.slice(0, 4) }, { name, charts: amounts.slice(4) });
  }
  assert.ok(await button(board, '페이지 추가').isDisabled());
  await action('대시보드 내보내기');
  await format.selectOption('pdf');
  await range.selectOption('all');
  await exportPdf('maximum', max, '영업 보고서 8');
  assert.doesNotMatch(await board.evaluate(el => el.outerHTML), secret);
  fs.writeFileSync(path.join(root, 'report-expected.json'), JSON.stringify(output, null, 2), { flag: 'wx' });
  await action('닫기');
  await button(role(page, 'alertdialog', '변경한 차트 닫기'), '저장하지 않고 닫기').click();
  await closed(board);
}

async function run() {
  assert.match(process.env.STACKPORT_CDP_URL, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.ok(root && path.isAbsolute(root) && root !== path.parse(root).root);
  const browser = await chromium.connectOverCDP(process.env.STACKPORT_CDP_URL);
  const [page] = browser.contexts()[0].pages();
  const errors = [];
  page.on('pageerror', error => errors.push(String(error)));
  try {
    page.setDefaultTimeout(15_000);
    await page.setViewportSize(desktop);
    await page.emulateMedia({ colorScheme: 'light' });
    await button(page, '명령 팔레트').waitFor();
    const invoke = (name, args) => page.evaluate(({ name, args }) => window.__TAURI_INTERNALS__.invoke(name, args), { name, args });
    const info = await invoke('get_runtime_info');
    const rel = path.relative(fs.realpathSync.native(root), fs.realpathSync.native(info.data_directory));
    assert.ok(rel && !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep));
    const file = path.join(root, 'report.sqlite');
    assert.ok(!fs.existsSync(file));
    const db = new DatabaseSync(file);
    try { seed(db); await verify(page, invoke, db, file); }
    finally { db.close(); }
    assert.deepEqual(errors, []);
    console.log('Dashboard current, all, custom and retry PDFs, tab boundaries, filtered snapshots and hidden-chart errors passed.');
  } catch (error) {
    await page.screenshot({ path: path.join(root, 'report-failure.png') }).catch(() => {});
    throw error;
  } finally { await browser.close(); }
}
run().catch(error => { console.error(error); process.exitCode = 1; });
