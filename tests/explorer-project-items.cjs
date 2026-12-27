// SP-UI-002. Run against a fresh, isolated Windows WebView2 workspace.
const assert = require('node:assert/strict');
const { createHash, randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { chromium } = require(process.env.STACKPORT_PLAYWRIGHT_PATH || 'playwright');
const root = process.env.STACKPORT_TEST_ROOT;
const data = process.env.STACKPORT_DATA_DIR;
const role = (scope, kind, name) => scope.getByRole(kind, { name, exact: true });
const button = (scope, name) => role(scope, 'button', name);
const dialog = (page, name) => role(page, 'dialog', name);

async function seed(invoke) {
  const empty = await invoke('create_project', { name: '빈 프로젝트' });
  const { id: projectId } = await invoke('create_project', { name: '물류 운영' });
  const directory = fs.mkdtempSync(path.join(root, 'explorer-'));
  const file = path.join(directory, 'private-source.sqlite');
  const db = new DatabaseSync(file);
  try {
    db.exec("CREATE TABLE private_shipments(center TEXT, units INTEGER);" +
      "INSERT INTO private_shipments VALUES ('private-center', 91)");
  } finally { db.close(); }
  const profile = await invoke('create_sqlite_profile', { projectId, name: '물류 집계', path: file, environment: 'DEV' });
  const output = path.join(directory, 'private-output');
  fs.mkdirSync(output);
  const prefix = 'private-snapshot';
  const saved = await invoke('save_sqlite_backup_plan', {
    profileId: profile.id,
    input: { directory: output, prefix, retention_days: 7, timeout_seconds: 60, retry_limit: 0 },
  });
  assert.equal(saved.plan.next_at, null);
  const document = { format: 1, kind: 'logical', name: '창고 재고 구조', relationships: [], entities: [
    { id: randomUUID(), name: 'private_inventory', columns: [
      { id: randomUUID(), name: 'private_stock', data_type: 'INTEGER', required: true, primary_key: true },
    ] },
  ] };
  await invoke('create_schema_model', { projectId, document });
  const template = { name: '월말 출고 합계', folder: '정산', favorite: false, dialect: 'sqlite',
    sql: "SELECT 'private-note' AS memo, SUM(units) FROM private_shipments" };
  await invoke('save_sql_template', { projectId, write: { kind: 'create', template } });
  const columns = ['center', 'units'].map(name =>
    createHash('sha256').update(JSON.stringify(['stackport.bi.column.v1', name])).digest('hex'));
  const chart = '센터별 수량';
  const board = await invoke('save_dashboard', { projectId, input: {
    id: null, revision: null, name: '배송 실적', source: { kind: 'sqlite_object', profile_id: profile.id, object: 'private_shipments' },
    layout: { columns, filter_columns: [], charts: [{ kind: 'bar', title: chart, color: '#117555', labels: true, unit: '개',
      dimension: 0, measure: 1, rollup: 'sum', sort: 'desc', limit: 8 }] },
  } });
  return { projectId, empty, profile, output, prefix, revision: saved.plan.revision, document, template, chart, board };
}

async function verify(page, invoke) {
  const errors = [];
  page.on('pageerror', error => errors.push(String(error)));
  const { projectId, empty, profile, output, prefix, revision, document, template, chart, board } = await seed(invoke);
  const executions = [];
  page.on('request', request => {
    const { hostname, pathname } = new URL(request.url());
    if (hostname === 'ipc.localhost' &&
        /^\/(?:prepare_query|read_dashboard_dataset|read_sqlite_dataset|run_query|run_object_query|execute_sqlite_sql_file|run_sqlite_backup_plan|run_backup_batch)$/.test(pathname)) {
      executions.push(pathname);
    }
  });
  await page.reload();
  const project = page.locator('#project-select');
  await project.selectOption(projectId);
  const explorer = role(page, 'complementary', '작업 공간 탐색기');
  const search = role(explorer, 'searchbox', '탐색기 검색');
  const toggle = button(explorer, '프로젝트 항목');
  const group = explorer.locator('#explorer-project-items');
  const items = [
    ['데이터 모델', document.name], ['대시보드', board.name],
    ['SQL 템플릿', template.name], ['백업 계획', profile.name],
  ];
  const rows = items.map(([kind, name]) => button(group, kind + ' ' + name + ' 열기'));
  const [model, dashboard, sql, backup] = rows;

  async function checkGroup() {
    for (const row of rows) await row.waitFor();
    assert.equal(await toggle.getAttribute('aria-controls'), 'explorer-project-items');
    assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
    assert.equal(await group.locator('button[aria-expanded]').count(), 0, 'Keep project items in one flat group');
    assert.doesNotMatch(await group.evaluate(node => node.outerHTML), /private[-_]|\.sqlite|SELECT /i);
  }
  await checkGroup();
  for (const colorScheme of ['light', 'dark']) {
    await page.emulateMedia({ colorScheme });
    await page.waitForSelector('html[data-color-scheme="' + colorScheme + '"]');
    await group.scrollIntoViewIfNeeded();
    assert.ok(await group.evaluate(node => node.scrollWidth <= node.clientWidth + 1));
    await explorer.screenshot({ path: path.join(root, 'explorer-project-items-' + colorScheme + '.png') });
  }
  await page.setViewportSize({ width: 720, height: 540 });
  await page.waitForFunction(() => window.innerWidth === 720);
  await group.scrollIntoViewIfNeeded();
  assert.ok(await explorer.evaluate(node => [node, ...node.querySelectorAll('.explorer-scroll,.explorer-project-item,.explorer-group-heading')]
    .every(element => element.scrollWidth <= element.clientWidth + 1)));
  for (const row of rows) {
    await row.scrollIntoViewIfNeeded();
    assert.ok(await row.evaluate(node => {
      const { left, right, top, bottom } = node.getBoundingClientRect();
      return [left + 6, right - 6].every(x => node.contains(document.elementFromPoint(x, (top + bottom) / 2)));
    }), 'The full row should be reachable in a narrow window');
  }
  const clip = await explorer.boundingBox();
  assert.ok(clip.width <= 230);
  await page.screenshot({ path: path.join(root, 'explorer-project-items-narrow.png'), clip });
  await page.setViewportSize({ width: 1450, height: 930 });
  await toggle.click();
  await group.waitFor({ state: 'hidden' });
  assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
  await search.fill('차트 배송');
  await dashboard.waitFor();
  await role(explorer, 'status', '').getByText('프로젝트 항목 1개', { exact: true }).waitFor();
  await search.clear();
  await group.waitFor({ state: 'hidden' });
  await toggle.click();
  await checkGroup();

  async function matchOnly(term, expected) {
    await search.fill(term);
    await expected.waitFor();
    for (const row of rows) assert.equal(await row.isVisible(), row === expected, term);
  }
  for (const [index, [kind, name]] of items.entries()) {
    await matchOnly(kind, rows[index]);
    await matchOnly(name, rows[index]);
  }
  await matchOnly(template.folder, sql);
  // Database rows may match a file path. Project items must only match public metadata.
  for (const term of ['private-note', 'private_shipments', 'private_inventory', 'private-source', 'private-output', prefix]) {
    await search.fill(term);
    await group.waitFor({ state: 'hidden' });
  }
  await search.clear();
  await checkGroup();

  async function dismiss(scope, label = '닫기') {
    await button(scope, label).click();
    await scope.waitFor({ state: 'detached' });
  }
  await model.click();
  const editor = role(page, 'region', '모델 문서 편집');
  await role(editor, 'heading', document.name).waitFor();
  const modelName = editor.getByLabel('모델 이름', { exact: true });
  assert.equal(await modelName.inputValue(), document.name);
  await modelName.fill('미공개 초안 제목');
  await model.getByText('v1 · 초안', { exact: true }).waitFor();
  assert.doesNotMatch(await group.innerText(), /미공개/);
  await modelName.fill(document.name);
  await model.getByText('v1', { exact: true }).waitFor();
  await dismiss(editor, '모델 닫기');

  await dashboard.click();
  const library = dialog(page, '저장한 대시보드');
  const preview = role(library, 'region', '대시보드 미리보기');
  await preview.getByText(chart, { exact: true }).waitFor();
  assert.equal(await button(library, board.name).getAttribute('aria-pressed'), 'true');
  assert.doesNotMatch(await preview.innerText(), /private-center/);
  assert.equal(await dialog(page, '대시보드 원본 확인').count(), 0);
  await dismiss(library);

  await sql.click();
  const templates = dialog(page, 'SQL 템플릿');
  const content = templates.getByLabel('저장된 템플릿 SQL', { exact: true });
  await content.waitFor();
  assert.equal(await content.textContent(), template.sql);
  assert.equal(await templates.locator('button[aria-pressed=true] strong').innerText(), template.name);
  await dismiss(templates);

  await backup.click();
  const plan = dialog(page, 'SQLite 백업 계획');
  const field = plan.getByLabel('파일 이름 접두어');
  await field.waitFor();
  assert.equal(await field.inputValue(), prefix);
  await dismiss(plan);
  assert.equal(await project.inputValue(), projectId);

  async function command(text, name) {
    await page.keyboard.press('Control+Shift+P');
    const palette = dialog(page, '명령 팔레트');
    const input = role(palette, 'combobox', '명령 검색');
    await input.fill(text);
    const result = palette.getByRole('option').filter({ hasText: name });
    await result.waitFor();
    assert.equal(await result.getAttribute('aria-selected'), 'true');
    assert.doesNotMatch(await result.innerText(), /private[-_]|SELECT /i);
    await input.press('Enter');
    await palette.waitFor({ state: 'detached' });
  }
  await command('대시보드 배송', board.name);
  await preview.getByText(chart, { exact: true }).waitFor();
  await dismiss(library);
  await command('백업 물류 DEV', profile.name);
  await field.waitFor();
  assert.equal(await field.inputValue(), prefix);
  await dismiss(plan);

  // Mutate a manual plan outside the UI while the explorer still shows its old revision.
  await invoke('save_sqlite_backup_plan', {
    profileId: profile.id,
    input: { directory: output, prefix: 'revised', revision, retention_days: 7, timeout_seconds: 60, retry_limit: 0 },
  });
  await backup.click();
  const stale = dialog(page, '백업 계획');
  await stale.getByRole('alert').getByText(/변경되었거나 삭제되었습니다/).waitFor();
  assert.equal(await plan.count(), 0);
  await dismiss(stale);
  await backup.click();
  await field.waitFor();
  assert.equal(await field.inputValue(), 'revised');
  await dismiss(plan);

  for (let i = 1; i <= 9; i++) {
    await invoke('create_schema_model', { projectId, document: { ...document, name: '추가 모델 ' + i } });
  }
  await button(explorer, '프로젝트 항목 새로고침').click();
  const more = button(group, '3개 더 보기');
  await more.waitFor();
  const last = button(group, '데이터 모델 추가 모델 9 열기');
  assert.equal(await last.count(), 0);
  await more.click();
  await last.waitFor();
  await button(group, '간략히 보기').click();
  await search.fill('추가 모델 9');
  await last.waitFor();
  await search.clear();
  await more.waitFor();

  await project.selectOption(empty.id);
  await toggle.waitFor({ state: 'hidden' });
  await group.waitFor({ state: 'hidden' });
  assert.equal(await project.inputValue(), empty.id);
  const markup = await explorer.evaluate(node => node.outerHTML);
  assert.doesNotMatch(markup, /private[-_]|\.sqlite/i);
  for (const [, name] of items) assert.ok(!markup.includes(name), name + ' leaked into the empty project');
  await search.fill(template.folder);
  assert.equal(await group.isVisible(), false);
  await search.clear();
  await project.selectOption(projectId);
  await checkGroup();
  assert.deepEqual(executions, [], 'Explorer searches and previews must not run queries or backups');
  assert.deepEqual((await invoke('sqlite_backup_plan', { profileId: profile.id })).runs, []);
  assert.deepEqual(fs.readdirSync(output), []);
  assert.deepEqual(errors, []);
}

async function run() {
  assert.match(process.env.STACKPORT_CDP_URL, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.ok(root && path.isAbsolute(root) && root !== path.parse(root).root);
  assert.ok(data && path.isAbsolute(data));
  const browser = await chromium.connectOverCDP(process.env.STACKPORT_CDP_URL);
  const [page] = browser.contexts()[0].pages();
  try {
    page.setDefaultTimeout(12000);
    await page.setViewportSize({ width: 1450, height: 930 });
    await button(page, '명령 팔레트').waitFor();
    const invoke = (name, args) => page.evaluate(({ name, args }) => window.__TAURI_INTERNALS__.invoke(name, args), { name, args });
    const info = await invoke('get_runtime_info');
    const workspace = fs.realpathSync.native(info.data_directory);
    assert.equal(path.relative(fs.realpathSync.native(data), workspace), '');
    const relative = path.relative(fs.realpathSync.native(root), workspace);
    assert.ok(relative && !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep));
    assert.deepEqual(await invoke('list_projects'), [], 'Start with a new isolated workspace');
    await verify(page, invoke);
    console.log('Project item visibility, search, previews, theme captures and project isolation passed.');
  } finally { await browser.close(); }
}

run().catch(error => { console.error(error); process.exitCode = 1; });
