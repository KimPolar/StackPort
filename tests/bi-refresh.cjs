// SP-BI-002/009/012/015 and SP-AT-020. Isolated Windows WebView2 with STACKPORT_MASK_COLUMNS=["protected"].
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
  db.exec('CREATE TABLE shipments(branch TEXT, units INTEGER, protected TEXT); BEGIN');
  const insert = db.prepare('INSERT INTO shipments VALUES (?, ?, ?)');
  for (let i = 0; i < 150; i++) insert.run(i % 2 ? '인천' : '대구', i % 2 ? 5 : 3, 'fixture-private-' + i);
  db.exec('COMMIT');
}

function totals(db, condition = '') {
  return db.prepare('SELECT branch, SUM(units) AS total FROM shipments ' + condition + ' GROUP BY branch')
    .all().map(row => row.branch + ' · ' + row.total).sort();
}

async function verify(page, invoke, db, file) {
  const errors = [];
  page.on('pageerror', error => errors.push(String(error)));
  assert.ok((await invoke('column_mask_settings')).locked.includes('protected'));
  const { id: projectId } = await invoke('create_project', { name: '조회 진단 검증' });
  await invoke('create_sqlite_profile', { projectId, name: '물류 센터', path: file, environment: 'DEV' });
  await page.reload();
  await page.getByLabel('프로젝트', { exact: true }).selectOption(projectId);
  const explorer = role(page, 'complementary', '작업 공간 탐색기');
  await button(explorer, '물류 센터 DEV').click();
  await button(explorer, 'shipments').click();
  const board = role(page, 'dialog', '결과 대시보드');
  const chart = board.locator('.bi-tile').first();
  const diagnostics = role(page, 'dialog', '조회 진단');
  const cache = diagnostics.getByLabel('조회 결과 캐시', { exact: true });
  const reuse = button(board, '캐시 사용');
  const action = name => button(board, name).click();
  const capture = (scope, name) => scope.screenshot({ path: path.join(root, name + '.png') });
  const first = totals(db, 'WHERE rowid <= 100');
  const original = totals(db);
  async function close(dialog) {
    await button(dialog, '닫기').click();
    await dialog.waitFor({ state: 'detached' });
  }
  async function check(scope, expected) {
    await board.getByText(scope, { exact: true }).waitFor();
    await button(chart, expected[0]).waitFor();
    const labels = await chart.locator('svg g[role="button"]').evaluateAll(nodes =>
      nodes.map(node => node.getAttribute('aria-label')));
    assert.deepEqual(labels.sort(), expected);
    assert.doesNotMatch(await board.evaluate(el => el.outerHTML), secret);
  }
  async function inspect() {
    await action('조회 진단');
    await diagnostics.waitFor();
    const text = await diagnostics.innerText();
    for (const label of ['SQLite 실행', '결과 예산', '최근 조회', '전체 스캔 단계']) {
      assert.ok(text.includes(label), 'Missing metric ' + label);
    }
    const stats = await diagnostics.locator('.bi-timing dd').allTextContents();
    assert.match(stats[1], /^[\d.,]+ ms$/);
    assert.match(stats[2], /^[\d.,]+ (?:KiB|B|MiB) \/ 8 MiB$/);
    const html = await diagnostics.evaluate(el => el.outerHTML);
    assert.doesNotMatch(html, secret);
    assert.doesNotMatch(html, /\bSELECT\s|FROM shipments|\.sqlite|대구|인천/);
    assert.ok(!html.includes(root));
  }
  const now = Date.now();
  async function advance(seconds) {
    await page.clock.setFixedTime(now + seconds * 1000);
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  }

  await advance(0);
  await button(page, '대시보드').click();
  await check('현재 페이지 · 100행', first);
  await action('전체 조회');
  await check('전체 조회 · 150행', original);
  await inspect();
  assert.equal(await cache.inputValue(), '0');
  assert.deepEqual(await cache.locator('option').evaluateAll(items => items.map(item => item.value)), ['0', '60', '300', '900']);
  await cache.selectOption('60');
  await capture(diagnostics, 'refresh-diagnostics');
  await page.keyboard.press('Escape');
  await diagnostics.waitFor({ state: 'detached' });

  // Only the underlying database changes. Reusing a cached snapshot must
  // render the old totals even though a new full query would see the update.
  await action('현재 페이지');
  await check('현재 페이지 · 100행', first);
  db.exec('UPDATE shipments SET units=units+2 WHERE rowid>100');
  const updated = totals(db);
  assert.notDeepEqual(updated, original);
  await reuse.click();
  await check('전체 조회 · 150행', original);
  await board.getByText(/캐시 사용 중/).first().waitFor();
  await action('새로고침');
  await check('전체 조회 · 150행', updated);
  assert.equal(await board.getByText(/캐시 사용 중/).count(), 0);

  // A cache hit 30s after a successful query must not extend its lifetime.
  await action('현재 페이지');
  await advance(30);
  await reuse.click();
  await check('전체 조회 · 150행', updated);
  await board.getByText(/캐시 사용 중/).first().waitFor();
  await action('대시보드 내보내기');
  const exportDialog = role(page, 'dialog', '대시보드 내보내기');
  await exportDialog.getByText(/캐시 사용 중/).waitFor();
  assert.equal(await exportDialog.getByText(/오래된 결과/).count(), 0);
  await advance(61);
  await exportDialog.getByText(/캐시 사용 중 · 오래된 결과/).waitFor();
  await close(exportDialog);
  await board.getByText(/오래된 결과/).first().waitFor();
  await check('전체 조회 · 150행', updated);
  await capture(board, 'refresh-expired');
  await action('보기 모드');
  await board.getByText(/오래된 결과/).first().waitFor();
  await action('대시보드 내보내기');
  await exportDialog.getByText(/캐시 사용 중 · 오래된 결과/).first().waitFor();
  await close(exportDialog);
  await action('편집 화면으로');
  await action('현재 페이지');
  await check('현재 페이지 · 100행', first);
  assert.equal(await reuse.count(), 0);
  await action('전체 조회');
  await check('전체 조회 · 150행', updated);
  assert.equal(await board.getByText(/오래된 결과/).count(), 0);

  // Verify the budget advice against the row limit and never show a
  // partial replacement if the next request exceeds the native cap.
  function append(count) {
    db.prepare("WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM seq WHERE i<?) " +
      "INSERT INTO shipments SELECT '대구',1,'fixture-private-extra' FROM seq").run(count);
  }
  append(7850);
  await action('새로고침');
  const atThreshold = totals(db);
  await check('전체 조회 · 8,000행', atThreshold);
  await inspect();
  await diagnostics.getByText(/80% 이상/).waitFor();
  await close(diagnostics);
  append(2001);
  await action('새로고침');
  await board.getByRole('alert').filter({ hasText: '최대 10,000행' }).waitFor();
  await check('전체 조회 · 8,000행', atThreshold);
  db.exec('DELETE FROM shipments WHERE rowid > 150');
  await action('새로고침');
  await check('전체 조회 · 150행', updated);
  await action('현재 페이지');
  await reuse.waitFor();
  await close(board);

  // A new dashboard instance must not inherit either the snapshot or its
  // policy. Start from a selected row on a different grid page this time.
  await button(page, '다음 페이지').click();
  await button(page, '행 선택').click();
  await page.getByLabel('101행 선택', { exact: true }).check();
  await button(page, '대시보드').click();
  const selected = totals(db, 'WHERE rowid=101');
  await check('선택한 행 · 1행', selected);
  assert.equal(await reuse.count(), 0);
  await action('전체 조회');
  await check('전체 조회 · 150행', updated);
  await inspect();
  assert.equal(await cache.inputValue(), '0');
  await cache.selectOption('300');
  await close(diagnostics);
  await action('선택한 행');
  await check('선택한 행 · 1행', selected);
  await reuse.click();
  await check('전체 조회 · 150행', updated);

  // The previous chart stays visible after failure, but it cannot be
  // loaded again as a valid cache entry, even within the five-minute TTL.
  db.exec('ALTER TABLE shipments RENAME TO archived_shipments');
  await action('새로고침');
  await board.getByRole('alert').filter({ hasText: '이전 결과' }).waitFor();
  await check('전체 조회 · 150행', updated);
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.waitForSelector('html[data-color-scheme="dark"]');
  await page.setViewportSize({ width: 450, height: 790 });
  await inspect();
  await diagnostics.getByText(/이전 결과/).first().waitFor();
  assert.equal(await diagnostics.getByText(/오래된 결과/).count(), 0);
  assert.ok(await diagnostics.evaluate(el => el.scrollWidth <= el.clientWidth));
  await capture(diagnostics, 'refresh-narrow-dark');
  await close(diagnostics);
  await action('선택한 행');
  await check('선택한 행 · 1행', selected);
  assert.equal(await reuse.count(), 0);
  await close(board);

  // An inexpensive initial query can be made slow after the editor has
  // produced a page. Exercise the real SQLite interrupt and timer paths.
  await page.setViewportSize(desktop);
  await page.emulateMedia({ colorScheme: 'light' });
  await button(page, '행 선택').click();
  db.exec('CREATE TABLE workload(n INTEGER); INSERT INTO workload VALUES (12)');
  await button(page, 'SQL 편집기').click();
  const editor = role(page, 'textbox', 'SQL 쿼리');
  await editor.fill("WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM seq " +
    "WHERE i<(SELECT n FROM workload)) SELECT '광주' AS depot, MAX(i) AS workload_total FROM seq");
  await editor.press('Control+Enter');
  await role(page, 'columnheader', 'workload_total').waitFor();
  await button(page, '대시보드').click();
  await action('전체 조회');
  await check('전체 조회 · 1행', ['광주 · 12']);
  db.exec('UPDATE workload SET n=1000000000');
  await action('새로고침');
  await action('조회 중단');
  await board.getByRole('alert').filter({ hasText: '조회 중단을 확인' }).waitFor();
  await check('전체 조회 · 1행', ['광주 · 12']);
  await action('새로고침');
  await board.getByRole('alert').filter({ hasText: '제한 시간 10초' }).waitFor({ timeout: 22000 });
  await check('전체 조회 · 1행', ['광주 · 12']);
  await inspect();
  await diagnostics.getByText(/10초 제한을 초과/).waitFor();
  const history = role(diagnostics, 'table', '최근 조회');
  const statuses = () => history.locator('tbody tr td:nth-child(3)').allTextContents();
  assert.deepEqual(await statuses(), ['시간 초과', '중단 확인', '완료']);
  assert.ok(!(await diagnostics.innerText()).includes('workload'));
  await close(diagnostics);
  db.exec('UPDATE workload SET n=19');
  await action('새로고침');
  await check('전체 조회 · 1행', ['광주 · 19']);
  const interval = board.getByLabel('자동 새로고침');
  await interval.selectOption('60');
  db.exec('UPDATE workload SET n=35');
  await advance(130);
  await check('전체 조회 · 1행', ['광주 · 35']);
  await inspect();
  assert.deepEqual(await statuses(), ['완료', '완료', '시간 초과', '중단 확인', '완료']);
  assert.equal(await history.locator('tbody tr td:nth-child(2)').first().innerText(), '자동');
  await capture(diagnostics, 'refresh-recovery');
  await close(diagnostics);
  await close(board);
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
    const file = path.join(root, 'refresh.sqlite');
    assert.ok(!fs.existsSync(file));
    const db = new DatabaseSync(file);
    try { seed(db); await verify(page, invoke, db, file); }
    finally { db.close(); }
    console.log('SQLite diagnostics, cache reuse, expiry, masking, cancellation, timeout and automatic recovery passed.');
  } catch (error) {
    await page.screenshot({ path: path.join(root, 'refresh-failure.png') }).catch(() => {});
    throw error;
  } finally { await browser.close(); }
}
run().catch(error => { console.error(error); process.exitCode = 1; });
