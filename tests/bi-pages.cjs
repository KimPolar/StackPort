// SP-BI-006/010. Isolated Windows WebView2 with STACKPORT_MASK_COLUMNS=["protected"].
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { chromium } = require(process.env.STACKPORT_PLAYWRIGHT_PATH || 'playwright');
const root = process.env.STACKPORT_TEST_ROOT;
const desktop = { width: 1450, height: 930 };
const role = (scope, kind, name) => scope.getByRole(kind, { name, exact: true });
const button = (scope, name) => role(scope, 'button', name);
const secret = /fixture-private|protected|••••/i;

function seed(db) {
  db.exec('CREATE TABLE sales(region TEXT, channel TEXT, units INTEGER, amount INTEGER, protected TEXT)');
  const insert = db.prepare('INSERT INTO sales VALUES (?, ?, ?, ?, ?)');
  for (const [i, region] of ['서울', '부산', '대전', '광주', '인천'].entries()) {
    for (const [j, channel] of ['직영점', '온라인', '대리점', '기타'].entries()) {
      insert.run(region, channel, 18 + i * 2 + j, 170 + i * 25 + j * 42, 'fixture-private-' + region);
    }
  }
}

async function verify(page, invoke, db, file) {
  assert.ok((await invoke('column_mask_settings')).locked.includes('protected'));
  const { id: projectId } = await invoke('create_project', { name: '페이지 검증' });
  await invoke('create_sqlite_profile', { projectId, name: '영업 실적', path: file, environment: 'DEV' });
  await page.reload();
  await page.getByLabel('프로젝트', { exact: true }).selectOption(projectId);
  const explorer = role(page, 'complementary', '작업 공간 탐색기');
  await button(explorer, '영업 실적 DEV').click();
  await button(explorer, 'sales').click();
  await button(page, '대시보드').click();
  const board = role(page, 'dialog', '결과 대시보드');
  const tabs = role(board, 'tablist', '대시보드 페이지');
  const tab = name => role(tabs, 'tab', name);
  const active = name => tabs.getByRole('tab', { name, exact: true, selected: true }).waitFor();
  const action = name => button(board, name).click();
  const tiles = board.locator('.bi-tile');
  const inspector = role(board, 'region', '차트 설정');
  const capture = (name, target = board) => target.screenshot({ path: path.join(root, name + '.png') });
  const [summary, sales, mix, detail] = ['전체 매출', '판매 분석', '채널 구성', '상세 비교'];
  const report = '분기 영업 보고서';
  const manage = role(page, 'dialog', '페이지 관리');
  const version = n => board.getByText(report + ' · v' + n, { exact: true }).waitFor();
  const closed = dialog => dialog.waitFor({ state: 'detached' });
  const counts = db.prepare('SELECT SUM(amount) AS revenue, SUM(units) AS volume, COUNT(*) AS n ' +
    'FROM sales WHERE ? IS NULL OR region = ?');

  async function editPage(label, name) {
    await action('페이지 관리');
    if (name) await role(manage, 'textbox', '페이지 이름').fill(name);
    await button(manage, label).click();
    if (label === '페이지 삭제') await button(manage, '삭제 확인').click();
    await closed(manage);
  }
  async function copy(name, copyName) {
    await active(name);
    await editPage('페이지 복제');
    await active(name + ' 사본');
    await editPage('이름 변경', copyName);
    await active(copyName);
  }
  async function editChart(index, title, kind) {
    await button(tiles.nth(index), '차트 설정').click();
    await inspector.getByLabel('제목').fill(title);
    if (kind) await inspector.getByLabel('차트 종류').selectOption(kind);
    await button(inspector, '완료').click();
    await closed(inspector);
  }
  async function checkPage(name, region = null) {
    await tab(name).click();
    await active(name);
    const { revenue, volume, n } = counts.get(region, region);
    await board.getByText('필터 결과 ' + n + '행', { exact: true }).waitFor();
    const totals = await tiles.locator('footer strong').evaluateAll(cells => cells.map(cell => cell.title));
    assert.deepEqual(totals, (name === summary ? [revenue] : [revenue, volume]).map(String));
    assert.doesNotMatch(await board.evaluate(el => el.outerHTML), secret);
  }
  async function arrow(from, key, to) {
    await tab(from).press(key);
    await active(to);
    assert.ok(await tab(to).evaluate(el => el === document.activeElement));
  }
  async function narrow(label) {
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.waitForSelector('html[data-color-scheme="dark"]');
    await page.setViewportSize({ width: 400, height: 800 });
    await tab(detail).click();
    await active(detail);
    await tab(detail).press('Home');
    await active(summary);
    assert.ok(await board.evaluate(el => el.scrollWidth <= el.clientWidth));
    await capture(label);
    await page.setViewportSize(desktop);
    await page.emulateMedia({ colorScheme: 'light' });
    await page.waitForSelector('html[data-color-scheme="light"]');
  }

  await action('전체 조회');
  await board.getByText('전체 조회 · 20행', { exact: true }).waitFor();
  await active('페이지 1');
  assert.equal(await tiles.count(), 2);
  await editPage('이름 변경', summary);
  await active(summary);
  await editChart(0, '지역별 매출액');
  await editChart(1, '채널별 판매량');
  await action('페이지 추가');
  const add = role(page, 'dialog', '페이지 추가');
  const title = role(add, 'textbox', '페이지 이름');
  await title.fill(summary);
  assert.ok(await button(add, '추가').isDisabled());
  await title.fill(sales);
  await button(add, '추가').click();
  await closed(add);
  await active(sales);
  assert.equal(await tiles.count(), 1);
  await button(tiles.first(), '차트 설정').click();
  const move = role(inspector, 'combobox', '다른 페이지로 이동');
  assert.ok(await move.isDisabled());
  await inspector.getByLabel('제목').fill('채널별 매출액');
  await inspector.getByLabel('그룹 기준').selectOption({ label: 'channel' });
  await inspector.getByLabel('집계 방식').selectOption('sum');
  await inspector.getByLabel('측정값').selectOption({ label: 'amount' });
  await button(inspector, '완료').click();
  await tab(summary).click();
  await button(tiles.last(), '차트 설정').click();
  await move.selectOption({ label: sales });
  await closed(inspector);
  await active(sales);
  assert.deepEqual(await tiles.locator('h3').allTextContents(), ['채널별 매출액', '채널별 판매량']);
  await checkPage(summary);
  await checkPage(sales);
  // A chart may be dropped onto a tab, or reordered on the same grid.
  const drag = async destination => {
    await tiles.last().locator('.bi-grip').dragTo(destination);
  };
  await drag(tab(summary));
  await active(summary);
  assert.deepEqual(await tiles.locator('h3').allTextContents(), ['지역별 매출액', '채널별 판매량']);
  await drag(tiles.first());
  assert.deepEqual(await tiles.locator('h3').allTextContents(), ['채널별 판매량', '지역별 매출액']);
  await tiles.first().locator('.bi-grip').dragTo(tab(sales));
  await active(sales);
  await checkPage(sales);
  await copy(sales, mix);
  await editChart(0, '채널별 매출 비중', 'donut');
  await copy(mix, detail);
  await editChart(0, '채널별 매출 비교', 'horizontal');
  await editPage('페이지 복제');
  await active(detail + ' 사본');
  // Fill the temporary page and verify the native presentation can show
  // all six charts together on a desktop. Narrow layouts stay scrollable.
  for (let i = 2; i < 6; i++) {
    await action('차트 추가');
    await button(inspector, '완료').click();
    await closed(inspector);
  }
  assert.equal(await tiles.count(), 6);
  assert.ok(await button(board, '차트 추가').isDisabled());
  await action('보기 모드');
  assert.ok(await board.locator('.bi-grid').evaluate(el => el.scrollHeight <= el.clientHeight + 1));
  await capture('pages-six');
  await page.setViewportSize({ width: 400, height: 690 });
  await button(tiles.last(), '데이터 검증').focus();
  assert.ok(await board.evaluate(el => el.scrollTop > 0));
  await page.keyboard.press('PageDown');
  await active(summary);
  assert.equal(await board.evaluate(el => el.scrollTop), 0);
  await page.keyboard.press('PageUp');
  await active(detail + ' 사본');
  await page.setViewportSize(desktop);
  await action('편집 화면으로');
  await editPage('페이지 삭제');
  assert.equal(await tab(detail + ' 사본').count(), 0);
  await tab(mix).click();
  await editPage('앞으로 이동');
  await active(mix);
  assert.equal(await tabs.getByRole('tab').count(), 4);
  await arrow(mix, 'ArrowRight', sales);
  await arrow(sales, 'End', detail);
  await arrow(detail, 'ArrowRight', summary);
  await arrow(summary, 'ArrowLeft', detail);
  await arrow(detail, 'Home', summary);
  await checkPage(mix);
  await capture('pages-board');
  await action('페이지 관리');
  await capture('pages-manage', manage);
  await page.keyboard.press('Escape');
  await closed(manage);
  await narrow('pages-narrow-dark');

  // A dashboard export covers the active page, even if the document has seven charts.
  await active(summary);
  await action('이 페이지 내보내기');
  const exporter = role(page, 'dialog', '대시보드 내보내기');
  const png = path.join(root, 'summary.png');
  await exporter.getByLabel('새 PNG 파일 경로').fill(png);
  await button(exporter, 'PNG 저장').click();
  await exporter.getByRole('status').filter({ hasText: 'PNG 저장 완료' }).waitFor();
  await button(exporter, '완료').click();
  await closed(exporter);
  const image = fs.readFileSync(png);
  assert.deepEqual([image.readUInt32BE(16), image.readUInt32BE(20)], [1184, 816]);
  await action('공통 필터');
  const editor = role(board, 'group', '공통 필터 설정');
  await editor.getByLabel('필터 값 검색').fill('서울');
  await button(editor, '적용').click();
  await closed(editor);
  for (const name of [summary, mix, sales, detail]) await checkPage(name, '서울');

  await action('대시보드 저장');
  const save = role(page, 'dialog', '대시보드 저장');
  await save.getByLabel('대시보드 이름').fill(report);
  await save.getByLabel('다시 열 때').selectOption({ label: 'SQLite · sales' });
  await button(save, '저장').click();
  await version(1);
  const [saved] = await invoke('list_dashboards', { projectId });
  const read = revision => invoke('read_dashboard', { projectId, id: saved.id, revision });
  const { layout } = await read(1);
  assert.equal(saved.chart_count, 7);
  const slices = names => names.map(name => ({ name, count: name === summary ? 1 : 2 }));
  assert.deepEqual(layout.pages, slices([summary, mix, sales, detail]));
  assert.deepEqual(layout.charts.map(chart => chart.title), [
    '지역별 매출액', '채널별 매출 비중', '채널별 판매량', '채널별 매출액', '채널별 판매량', '채널별 매출 비교', '채널별 판매량',
  ]);
  assert.doesNotMatch(JSON.stringify(layout), secret);
  assert.doesNotMatch(JSON.stringify(layout), /서울|region|channel|amount|units|"(?:id|active|selected|interval)"/);
  await action('닫기');
  await closed(board);
  await button(explorer, '저장한 대시보드').click();
  const library = role(page, 'dialog', '저장한 대시보드');
  await library.getByText('페이지 4개 · 차트 7개', { exact: true }).waitFor();
  const preview = role(library, 'region', '대시보드 미리보기');
  assert.deepEqual(await preview.locator('summary strong').allTextContents(), [summary, mix, sales, detail]);
  await preview.getByText(mix, { exact: true }).click();
  await preview.getByText('채널별 매출 비중', { exact: true }).waitFor();
  await capture('pages-library', library);
  await button(library, '원본 확인').click();
  await button(role(page, 'dialog', '대시보드 원본 확인'), '조회 후 열기').click();
  await version(1);
  await active(summary);
  db.exec("INSERT INTO sales VALUES ('서울', '온라인', 7, 97, 'fixture-private-new')");
  await action('새로고침');
  await board.getByText('전체 조회 · 21행', { exact: true }).waitFor();
  for (const name of [summary, detail, sales, mix]) await checkPage(name);
  await editPage('뒤로 이동');
  await active(mix);
  await board.getByText(report + ' · v1 · 변경됨', { exact: true }).waitFor();
  await action('대시보드 저장');
  await button(save, '저장').click();
  await version(2);
  assert.deepEqual((await read(2)).layout.pages, slices([summary, sales, mix, detail]));
  assert.deepEqual((await read(1)).layout, layout);
  await action('보기 모드');
  await button(board, '편집 화면으로').waitFor();
  for (const label of ['차트 설정', '차트 추가', '페이지 관리', '페이지 추가', '대시보드 저장']) {
    assert.equal(await button(board, label).count(), 0);
  }
  await capture('pages-view');
  await narrow('pages-view-narrow-dark');
  await action('다음 페이지');
  await active(sales);
  await action('이전 페이지');
  await active(summary);
  await tab(summary).focus();
  await page.keyboard.press('PageUp');
  await active(detail);
  await tiles.last().getByRole('button', { name: '데이터 검증' }).focus();
  await page.keyboard.press('PageDown');
  await active(summary);
  await action('공통 필터');
  await button(editor, '취소').click();
  await closed(editor);
  await page.keyboard.press('PageDown');
  await active(sales);
  await page.keyboard.press('F11');
  await button(board, '전체 화면 종료').waitFor();
  await action('전체 화면 종료');
  await button(board, '전체 화면').waitFor();
  await tab(detail).click();
  await active(detail);
  const interval = role(board, 'combobox', '페이지 전환 간격');
  await interval.selectOption('5');
  if (await page.evaluate(() => document.hidden)) {
    const session = await page.context().newCDPSession(page);
    await session.send('Emulation.setFocusEmulationEnabled', { enabled: true });
  }
  assert.equal(await page.evaluate(() => document.hidden), false);
  await action('자동 전환 시작');
  await button(board, '자동 전환 정지').waitFor();
  await action('공통 필터');
  await editor.waitFor();
  await board.getByText('대기 중', { exact: true }).waitFor();
  // Keep the form open past the next transition. The timer should only
  // restart once the user has finished editing the common filter.
  await new Promise(resolve => setTimeout(resolve, 5200));
  await active(detail);
  await button(editor, '취소').click();
  await closed(editor);
  await active(summary);
  await action('자동 전환 정지');
  await button(board, '자동 전환 시작').waitFor();
  await active(summary);
  await action('전체 화면');
  await button(board, '전체 화면 종료').waitFor();
  await page.keyboard.press('Escape');
  await button(board, '보기 모드').waitFor();
  await version(2);
  await action('닫기');
  await closed(board);
  await button(page, '전체 화면').waitFor();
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
    const file = path.join(root, 'pages.sqlite');
    assert.ok(!fs.existsSync(file));
    const db = new DatabaseSync(file);
    try { seed(db); await verify(page, invoke, db, file); }
    finally { db.close(); }
    assert.deepEqual(errors, []);
    console.log('SQLite dashboard pages, 7 charts, versioned order, sharing filters, refresh, active page PNG and timed navigation passed.');
  } catch (error) {
    await page.screenshot({ path: path.join(root, 'pages-failure.png') }).catch(() => {});
    throw error;
  } finally { await browser.close(); }
}
run().catch(error => { console.error(error); process.exitCode = 1; });
