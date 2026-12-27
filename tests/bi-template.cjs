// Requires a fresh isolated Windows WebView2 instance with STACKPORT_MASK_COLUMNS=["protected"].
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { chromium } = require(process.env.STACKPORT_PLAYWRIGHT_PATH || 'playwright');
const root = process.env.STACKPORT_TEST_ROOT;
const role = (scope, kind, name) => scope.getByRole(kind, { name, exact: true });
const button = (scope, name) => role(scope, 'button', name);
const dialog = (scope, name) => role(scope, 'dialog', name);
const sql = 'SELECT period AS private_period, amount AS private_amount, protected FROM sales WHERE units >= :min ' +
  'AND (WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM seq ' +
  'WHERE i<(SELECT n FROM workload)) SELECT MAX(i) FROM seq)>0';
const dashboardName = '월별 매출 현황';
const chartTitle = '판매액 합계';
const firstMin = '641002349810';
const nextMin = '641002349820';

async function bind(prompt, value) {
  const input = prompt.getByLabel(':min 값', { exact: true });
  assert.equal(await input.inputValue(), '');
  await prompt.getByLabel(':min 형식', { exact: true }).selectOption('integer');
  await input.fill(value);
  await button(prompt, '매개변수로 실행').click();
  await prompt.waitFor({ state: 'detached' });
}

async function verify(page, invoke, file, db) {
  db.exec("CREATE TABLE workload(n INTEGER); INSERT INTO workload VALUES (1);" +
    "CREATE TABLE sales(period TEXT, units INTEGER, amount INTEGER, protected TEXT);" +
    "INSERT INTO sales VALUES ('1월',641002349810,35,'fixture-secret-a')," +
    "('2월',641002349820,15,'fixture-secret-b'), ('2월',641002349815,5,'fixture-secret-c')");
  const { id: projectId } = await invoke('create_project', { name: '템플릿 대시보드 검증' });
  const profile = await invoke('create_sqlite_profile', { projectId, name: '지역 매출', path: file, environment: 'DEV' });
  const template = { name: '월별 요약', folder: '', favorite: false, dialect: 'sqlite', sql };
  const saved = await invoke('save_sql_template', { projectId, write: { kind: 'create', template } });
  await page.reload();
  await page.getByLabel('프로젝트', { exact: true }).selectOption(projectId);
  const explorer = role(page, 'complementary', '작업 공간 탐색기');
  await button(explorer, '지역 매출 DEV').click();
  await button(explorer, 'sales').click();
  await button(page, 'SQL 편집기').click();
  const editor = role(page, 'textbox', 'SQL 쿼리');
  await editor.fill(sql);
  await editor.press('Control+Enter');
  await bind(dialog(page, 'SQL 매개변수'), firstMin);
  await role(page, 'columnheader', 'private_period').waitFor();
  await button(page, '대시보드').click();
  const dashboard = dialog(page, '결과 대시보드');
  const chart = dashboard.locator('.bi-tile').first();
  await button(chart, '1월 · 35').waitFor();
  await button(chart, '2월 · 20').waitFor();
  await button(chart, '차트 설정').click();
  const settings = role(dashboard, 'region', '차트 설정');
  await settings.getByLabel('제목').fill(chartTitle);
  await button(settings, '완료').click();
  await button(dashboard, '대시보드 저장').click();
  const save = dialog(page, '대시보드 저장');
  await save.getByLabel('대시보드 이름').fill(dashboardName);
  await save.getByLabel('다시 열 때').selectOption({ label: 'SQL 템플릿 · 월별 요약' });
  await button(save, '저장').click();
  await save.waitFor({ state: 'detached' });
  await dashboard.getByText(dashboardName + ' · v1').waitFor();
  await button(dashboard, '닫기').click();
  await dashboard.waitFor({ state: 'detached' });

  // Only the reference and layout should live in dashboard metadata. The template owns its SQL.
  const summaries = await invoke('list_dashboards', { projectId });
  assert.equal(summaries.length, 1);
  const read = () => invoke('read_dashboard', { projectId, id: summaries[0].id, revision: 1 });
  const record = await read();
  assert.deepEqual(record.source, {
    kind: 'sqlite_template', profile_id: profile.id, template_id: saved.id, template_revision: saved.revision,
  });
  assert.equal(record.layout.charts[0].title, chartTitle);
  assert.ok(record.layout.columns.length >= 2 && record.layout.columns.every(value => /^[a-f0-9]{64}$/.test(value)));
  const metadata = JSON.stringify([summaries, record]);
  assert.doesNotMatch(metadata, /SELECT|FROM sales|:min|private_period|private_amount|protected|fixture-secret|1월|2월|\.sqlite/i);
  assert.ok(!metadata.includes(firstMin) && !metadata.includes(nextMin));

  // Reset editor state and change the source before entering the new parameter.
  await page.reload();
  await page.getByLabel('프로젝트', { exact: true }).selectOption(projectId);
  db.exec('UPDATE sales SET amount=amount+7 WHERE units=641002349820');
  await button(explorer, '저장한 대시보드').click();
  const library = dialog(page, '저장한 대시보드');
  await button(library, dashboardName).click();
  await button(library, '원본 확인').click();
  const source = dialog(page, '대시보드 원본 확인');
  await source.getByText('지역 매출 · DEV', { exact: true }).waitFor();
  await source.getByText('SQL 템플릿 · 월별 요약 · v1', { exact: true }).waitFor();
  await button(source, '조회 후 열기').click();
  const parameters = dialog(page, '대시보드 매개변수');
  const input = parameters.getByLabel(':min 값', { exact: true });
  assert.equal(await input.inputValue(), '');
  await parameters.getByLabel(':min 형식').selectOption('integer');
  await input.fill(nextMin);
  db.exec('UPDATE workload SET n=1000000000');
  await button(parameters, '매개변수로 실행').click();
  await button(parameters, '조회 중단').waitFor();
  // Confirm that SQLite holds the read transaction before requesting a stop.
  const deadline = Date.now() + 5000;
  while (true) {
    try { db.exec('BEGIN EXCLUSIVE; ROLLBACK'); }
    catch (error) { assert.match(error.message, /locked/); break; }
    assert.ok(Date.now() < deadline, 'the saved query never acquired a read lock');
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  await button(parameters, '조회 중단').click();
  await parameters.getByRole('alert').filter({ hasText: '조회 중단을 확인' }).waitFor();
  assert.equal(await dashboard.count(), 0);
  assert.equal(await input.inputValue(), nextMin);
  db.exec('UPDATE workload SET n=1');
  await button(parameters, '매개변수로 실행').click();
  await parameters.waitFor({ state: 'detached' });
  await dashboard.getByText('필터 결과 1행', { exact: true }).waitFor();
  await chart.getByText(chartTitle, { exact: true }).first().waitFor();
  await button(chart, '2월 · 22').waitFor();
  assert.equal(await chart.locator('svg g[role="button"]').count(), 1);
  assert.doesNotMatch(await dashboard.evaluate(el => el.outerHTML), /fixture-secret|protected|••••/i);
  await button(dashboard, '조회 진단').click();
  const diagnostics = dialog(page, '조회 진단');
  await diagnostics.getByText('SQLite 실행', { exact: true }).waitFor();
  await diagnostics.getByText('열기', { exact: true }).waitFor();
  assert.equal(await diagnostics.getByLabel('조회 결과 캐시').count(), 0);
  const html = await diagnostics.evaluate(el => el.outerHTML);
  assert.doesNotMatch(html, /fixture-secret|protected|••••|SELECT|FROM sales|:min|private_period|private_amount|\.sqlite/i);
  assert.ok(!html.includes(firstMin) && !html.includes(nextMin));
  await button(diagnostics, '닫기').click();
  await diagnostics.waitFor({ state: 'detached' });
  db.exec('UPDATE sales SET amount=amount+10');
  await button(dashboard, '새로고침').click();
  await button(chart, '2월 · 32').waitFor();

  // Both the old SQL and the edited SQL would return different totals now.
  db.exec('UPDATE sales SET amount=amount+100');
  const changed = await invoke('save_sql_template', { projectId, write: {
    kind: 'update', id: saved.id, revision: saved.revision, template: { ...template, sql: sql.replace('>=', '<') },
  } });
  assert.equal(changed.revision, saved.revision + 1);
  await button(dashboard, '새로고침').click();
  const alert = dashboard.getByRole('alert').filter({ hasText: '이전 결과' });
  await alert.waitFor();
  assert.match(await alert.textContent(), /템플릿/);
  await button(chart, '2월 · 32').waitFor();
  assert.deepEqual(await read(), record);
  await dashboard.screenshot({ path: path.join(root, 'dashboard-template-stale.png') });
  await button(dashboard, '닫기').click();
  await dashboard.waitFor({ state: 'detached' });
  await button(explorer, '저장한 대시보드').click();
  await button(library, '원본 확인').click();
  await library.getByRole('alert').filter({ hasText: 'SQL 템플릿이 변경' }).waitFor();
  assert.equal(await source.count(), 0);
  await button(library, '닫기').click();
}

async function run() {
  assert.match(process.env.STACKPORT_CDP_URL, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.ok(root && path.isAbsolute(root) && root !== path.parse(root).root);
  const browser = await chromium.connectOverCDP(process.env.STACKPORT_CDP_URL);
  const [page] = browser.contexts()[0].pages();
  try {
    page.setDefaultTimeout(12_000);
    await button(page, '명령 팔레트').waitFor();
    const invoke = (name, args) => page.evaluate(({ name, args }) => window.__TAURI_INTERNALS__.invoke(name, args), { name, args });
    const info = await invoke('get_runtime_info');
    const rel = path.relative(fs.realpathSync.native(root), fs.realpathSync.native(info.data_directory));
    assert.ok(rel && !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep));
    assert.ok((await invoke('column_mask_settings')).locked.includes('protected'));
    const file = path.join(root, 'dashboard-template.sqlite');
    assert.ok(!fs.existsSync(file));
    const errors = [];
    page.on('pageerror', error => errors.push(String(error)));
    await page.setViewportSize({ width: 1450, height: 930 });
    const db = new DatabaseSync(file);
    try {
      await verify(page, invoke, file, db);
      assert.deepEqual(errors, []);
    } catch (error) {
      await page.screenshot({ path: path.join(root, 'dashboard-template-failure.png') }).catch(() => {});
      throw error;
    } finally { db.close(); }
    console.log('SQLite SQL template dashboard reference, fresh bindings, masked layout and stale refresh passed.');
  } finally { await browser.close(); }
}
run().catch(error => { console.error(error); process.exitCode = 1; });
