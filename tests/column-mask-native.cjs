// Launch an isolated app and either postgres-smoke.cjs or mysql-smoke.cjs
// with STACKPORT_MASK_TEST=1 and STACKPORT_MASK_COLUMNS=["mask_email","mask_blob","mask_id"].
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const root = process.env.STACKPORT_TEST_ROOT;
const marker = '••••';
const masked = ['mask_email', 'mask_blob', 'mask_id'];
const hidden = /hidden@mask\.invalid|1234567[12]|00ff4a/i;
const expectedRows = ['visible-one', 'visible-two'].map(label => [marker, label, marker, marker]);
const role = (scope, kind, name) => scope.getByRole(kind, { name, exact: true });
const button = (scope, name) => role(scope, 'button', name);
const field = (scope, name) => scope.getByLabel(name, { exact: true });

function seed(pg, fixture, admin) {
  const table = pg ? 'report.mask_demo' : 'visible_db.mask_demo';
  const schema = pg ? 'report' : 'visible_db';
  const engine = pg ? '' : 'ENGINE=InnoDB';
  const sql = [
    'CREATE TABLE ' + table + ' (mask_id INT PRIMARY KEY, label TEXT, mask_email TEXT, mask_blob ' +
      (pg ? 'bytea' : 'BLOB') + ') ' + engine + ';',
    'INSERT INTO ' + table + " VALUES (12345671, 'visible-one', 'hidden@mask.invalid', " +
      (pg ? "decode('00ff4a', 'hex')" : '0x00ff4a') + "), (12345672, 'visible-two', NULL, NULL);",
    'CREATE TABLE ' + schema + '.mask_child (parent_id INT, FOREIGN KEY(parent_id) REFERENCES ' + table + '(mask_id)) ' + engine + ';',
    pg ? 'GRANT SELECT, UPDATE ON report.mask_demo, report.mask_child TO fixture_reader;'
      : "GRANT UPDATE ON visible_db.mask_demo TO 'catalog_reader'@'%';",
  ].join('\n');
  if (pg) {
    const file = path.join(root, 'mask-test.sql');
    fs.writeFileSync(file, sql, { flag: 'wx' });
    fixture.runScript(file);
  } else admin(sql);
}

// Inspect the actual IPC replies, including fields that are never rendered.
async function verifyReplies(invoke, pg, profile, password) {
  const access = { password, confirmation: 'PROD', gridEdit: true };
  const { id, grid_edit } = pg ? await invoke('open_postgres', { profile, ...access }) :
    await invoke('open_mysql', { profileId: profile.id, revision: profile.revision, ...access });
  const schema = pg ? 'report' : 'visible_db';
  const table = 'mask_demo';
  const scope = { kind: 'document' };
  const source = 'SELECT mask_id, label, mask_email, mask_blob FROM ' + schema + '.' + table + ' ORDER BY mask_id';
  const read = result => {
    assert.doesNotMatch(JSON.stringify(result), hidden);
    return result.rows.map(row => row.map(cell => pg ? cell.value : cell.text));
  };
  try {
    assert.equal(grid_edit, true);
    const query = pg ? await invoke('execute_postgres_sql', { id, request: randomUUID(), scope, source })
      : await invoke('run_mysql_sql', { id, requestId: randomUUID(), database: schema, sql: source, parameters: [] });
    assert.deepEqual(read(query), expectedRows);
    const script = source + ";\nSELECT 'visible-three' AS label, NULL AS mask_id";
    if (pg) {
      const { id: object } = await invoke('resolve_postgres_catalog_object', { id, profileId: profile.id, schema, name: table });
      const browse = layout => invoke('postgres_page', { id, object, rowPage: 0, columnPage: 0, layout });
      const data = await browse();
      assert.deepEqual(read(data), expectedRows);
      assert.deepEqual(data.columns.map(column => column.value_kind), [null, 'text', null, null]);
      assert.equal(data.row_stamps, null);
      assert.match(data.edit_reason, /마스킹/);
      assert.ok(!data.row_insert && !data.row_update && !data.row_delete && !data.row_paste);
      await assert.rejects(invoke('begin_postgres_row_change', { id, object, change: { kind: 'insert' } }), /마스킹/);
      const pinned = await browse({ hidden: ['mask_id'], pinned: ['mask_blob'] });
      assert.deepEqual(read(pinned), expectedRows.map(row => [marker, row[1], marker]));
      assert.equal(pinned.row_stamps, null);
      assert.deepEqual(await invoke('postgres_relations', { id, object }), []);
      const target = { object, column: 'mask_blob', row: data.value_rows[0] };
      const destination = path.join(root, 'protected.bin');
      await assert.rejects(invoke('postgres_value_page', { id, target, page: 0 }), /마스킹/);
      await assert.rejects(invoke('postgres_value_representation', { id, target }), /마스킹/);
      await assert.rejects(invoke('save_postgres_value', { id, target, destination }), /마스킹/);
      assert.equal(fs.existsSync(destination), false);
      const batch = path.join(root, 'script-masked.json');
      const result = await invoke('execute_postgres_script', { id, request: randomUUID(), input: {
        source: script + ';\nSELECT $1::text AS mask_email', scope, autocommit: true, confirmation: 'PROD',
        bindings: [{ index: 1, value: { kind: 'text', value: 'hidden@mask.invalid' } }], export_destination: batch,
      } });
      assert.equal(result.status, 'succeeded');
      assert.equal(result.export_report.masked_fields, 8);
      const rows = [expectedRows, [['visible-three', marker]], [[marker]]];
      assert.deepEqual(result.statements.map(read), rows);
      const json = fs.readFileSync(batch, 'utf8');
      assert.doesNotMatch(json, hidden);
      assert.deepEqual(JSON.parse(json).statements.map(item => item.rows), rows);
    } else {
      const data = await invoke('mysql_table', { id, database: schema, table, includeRows: true });
      assert.deepEqual(read(data), expectedRows);
      assert.equal(data.edit, undefined);
      assert.deepEqual(data.rows[0][3], data.rows[1][3]);
      await assert.rejects(invoke('preview_mysql_grid_edit', {
        id, database: schema, table, stamp: { keys: ['1'], schema: 'x', row: '0'.repeat(64) },
        changes: [{ column: 'label', value: { kind: 'text', value: 'rejected' } }],
      }), /InnoDB|마스킹/);
      assert.deepEqual(await invoke('mysql_relations', { id, database: schema, table }), []);
      const result = await invoke('run_mysql_script', { id, requestId: randomUUID(), input: {
        sql: script, scope, autocommit: true, confirmation: 'PROD', database: schema, parameters: [],
      } });
      assert.equal(result.status, 'succeeded');
      assert.deepEqual(result.statements.map(item => read(item.sets[0])), [expectedRows, [['visible-three', marker]]]);
    }
    const search = term => invoke(pg ? 'search_postgres_values' : 'search_mysql_values', {
      id, request: randomUUID(), input: { term, schema, table, column: '', case_sensitive: false, whole: true },
    });
    assert.deepEqual((await search('hidden@mask.invalid')).hits, []);
    const match = await search('visible-one');
    assert.deepEqual(match.hits.map(hit => [hit.column, hit.keys]), [['label', []]]);
  } finally { await invoke(pg ? 'close_postgres' : 'close_mysql', { id }); }
}

function verifyText(text, format) {
  assert.doesNotMatch(text, hidden);
  assert.match(text, /visible-one/);
  assert.equal(text.split(marker).length - 1, 6);
  if (format === 'json') {
    const result = JSON.parse(text);
    assert.deepEqual(result.rows, expectedRows);
    const privateFields = result.columns.filter(col => masked.includes(col.name));
    assert.equal(privateFields.length, 3);
    assert.ok(privateFields.every(col => col.data_type === 'text' && !col.encoding));
  }
}

async function verifyClipboard(page, grid) {
  // Only collect test writes. Never read or modify the system clipboard.
  await page.evaluate(() => Object.defineProperty(navigator.clipboard, 'writeText', {
    configurable: true, value: async text => { window.testRows = text; },
  }));
  await button(page, '행 선택').click();
  await field(grid, '이 페이지의 행 모두 선택').check();
  const options = role(page, 'group', '선택한 행 복사 옵션');
  for (const format of ['tsv', 'csv', 'json', 'sql']) {
    await field(options, '복사 형식').selectOption(format);
    await page.evaluate(() => { window.testRows = null; });
    await button(options, '선택한 행 복사').click();
    await page.waitForFunction(() => typeof window.testRows === 'string');
    verifyText(await page.evaluate(() => window.testRows), format);
  }
  await button(page, '행 선택').click();
}

async function verifySqlHistory(page, pg) {
  await button(page, 'SQL 편집기').click();
  const editor = role(page, 'textbox', pg ? 'PostgreSQL SQL 쿼리' : 'MySQL SQL 문장');
  const results = role(page, 'table', pg ? 'PostgreSQL SQL 데이터' : 'MySQL SQL 결과 표');
  const dialog = role(page, 'dialog', '최근 SQL');
  const keep = role(dialog, 'checkbox', '이 연결의 SQL 원문 보관');
  const reveal = button(dialog, 'SQL 원문 표시');
  const execute = async suffix => {
    const query = "SELECT 'hidden@mask.invalid' AS mask_email, 'visible-" + suffix + "' AS label;";
    await editor.fill(query);
    if (pg) await editor.press('Control+Enter');
    else await button(page, '문장 실행').click();
    await results.getByText('visible-' + suffix, { exact: true }).waitFor();
    assert.doesNotMatch(await results.innerText(), hidden);
    assert.match(await results.innerText(), /••••/);
    await button(page, '최근 SQL').click();
    await dialog.getByText('화면에 1개 행').waitFor();
    assert.doesNotMatch(await dialog.textContent(), hidden);
    return query;
  };
  await execute('first');
  assert.equal(await keep.isChecked(), false);
  await keep.check();
  assert.equal(await reveal.count(), 0);
  await button(dialog, '닫기').click();
  const query = await execute('next');
  await reveal.click();
  assert.equal(await field(dialog, '실행한 SQL 원문').textContent(), query);
  await button(dialog, '원문 다시 가리기').click();
  assert.doesNotMatch(await dialog.textContent(), hidden);
  await keep.uncheck();
  assert.equal(await reveal.count(), 0);
  await button(dialog, '닫기').click();
  await button(page, '대시보드').click();
  const dashboard = role(page, 'dialog', '결과 대시보드');
  await dashboard.getByText('필터 결과 1행', { exact: true }).waitFor();
  const html = await dashboard.evaluate(node => node.outerHTML);
  assert.doesNotMatch(html, hidden);
  assert.doesNotMatch(html, /mask_email|••••/i);
  assert.match(html, /visible-next/);
  assert.equal(await button(dashboard, '전체 조회').count(), 0);
  await button(dashboard, '대시보드 저장').click();
  const save = role(page, 'dialog', '대시보드 저장');
  await save.getByLabel('대시보드 이름').fill('값 없는 구성');
  assert.deepEqual(await save.getByLabel('다시 열 때').locator('option').allTextContents(), ['결과 표에서 구성만 적용']);
  await button(save, '저장').click();
  await dashboard.getByText('값 없는 구성 · v1', { exact: true }).waitFor();
  await button(dashboard, '저장한 대시보드').click();
  const library = role(page, 'dialog', '저장한 대시보드');
  await button(library, '현재 결과에 적용').click();
  await library.waitFor({ state: 'detached' });
  assert.doesNotMatch(await dashboard.evaluate(node => node.outerHTML), /mask_email|hidden@mask\.invalid|••••/i);
  await button(dashboard, '닫기').click();
  await dashboard.waitFor({ state: 'detached' });
}

async function verify(page, fixture, engine, password, admin) {
  assert.match(process.env.STACKPORT_CDP_URL, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.ok(path.isAbsolute(root) && path.resolve(root) !== path.parse(root).root);
  const pg = engine === 'PostgreSQL';
  const label = pg ? 'PostgreSQL' : 'MySQL';
  page.setDefaultTimeout(15_000);
  await page.setViewportSize({ width: 1590, height: 960 });
  await button(page, '명령 팔레트').waitFor();
  const invoke = (name, args) => page.evaluate(({ name, args }) => window.__TAURI_INTERNALS__.invoke(name, args), { name, args });
  const info = await invoke('get_runtime_info');
  const rel = path.relative(fs.realpathSync.native(root), fs.realpathSync.native(info.data_directory));
  assert.ok(rel && !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep));
  const policy = await invoke('column_mask_settings');
  for (const name of masked) assert.ok(policy.locked.includes(name), 'Set STACKPORT_MASK_COLUMNS before starting the app');
  seed(pg, fixture, admin);
  const { id: projectId } = await invoke('create_project', { name: engine + ' 열 마스킹' });
  const profile = await invoke(pg ? 'create_postgres_profile' : 'create_mysql_profile', { projectId, input: {
    name: '마스킹 검증', host: 'localhost', port: fixture.port, environment: 'PROD', ca_path: fixture.ca,
    ...(pg ? { username: 'fixture_reader', database: 'postgres' } : { username: 'catalog_reader', database: 'visible_db', tls: true }),
  } });
  await verifyReplies(invoke, pg, profile, password);
  await page.reload();
  await field(page, '프로젝트').selectOption(projectId);
  await button(page, label + ' 마스킹 검증 열기').click();
  await button(page, label + ' 연결').click();
  const login = role(page, 'dialog', pg ? 'PostgreSQL 연결' : 'MySQL 계열 연결');
  await login.getByLabel('이 연결에서 데이터 그리드 편집 허용').check();
  await field(login, label + ' 암호').fill(password);
  await login.getByLabel('운영 환경 확인').fill('PROD');
  await button(login, '연결').click();
  await login.waitFor({ state: 'detached' });
  if (pg) {
    const objects = role(page, 'complementary', 'PostgreSQL 객체 탐색');
    await button(objects, 'report').click();
    await button(objects, 'mask_demo 테이블').click();
  } else {
    const objects = role(page, 'region', 'MySQL 테이블과 뷰');
    await objects.getByRole('button', { name: /mask_demo/ }).click();
    await button(page, '데이터 미리보기').click();
  }
  const grid = role(page, 'table', pg ? 'PostgreSQL 데이터' : 'MySQL 데이터 미리보기');
  await grid.getByText('visible-two', { exact: true }).waitFor();
  assert.doesNotMatch(await grid.evaluate(el => el.outerHTML), hidden);
  assert.equal((await grid.locator('tbody').innerText()).split(marker).length - 1, 6);
  assert.equal(await grid.getByRole('button', { name: /편집|원본 열기|삭제/ }).count(), 0);
  await grid.screenshot({ path: path.join(root, engine + '-masked.png') });
  await button(page, '행 보기').click();
  const record = role(page, 'dialog', '행 보기');
  for (const value of ['visible-one', 'visible-two']) {
    if (value === 'visible-two') await button(record, '다음 행').click();
    await record.getByText(value, { exact: true }).waitFor();
    const fields = record.locator('.record-fields');
    assert.doesNotMatch(await fields.evaluate(el => el.outerHTML), hidden);
    assert.equal((await fields.innerText()).split(marker).length - 1, 3);
  }
  await page.keyboard.press('Escape');
  await record.waitFor({ state: 'hidden' });
  if (pg) await verifyClipboard(page, grid);
  for (const format of ['CSV', 'JSON']) {
    const output = path.join(root, 'masked.' + format.toLowerCase());
    await button(page, '결과 내보내기').click();
    const dialog = role(page, 'dialog', '결과 내보내기');
    await dialog.getByLabel('파일 형식').selectOption(format);
    await field(dialog, '새 ' + format + ' 파일 경로').fill(output);
    await button(dialog, format + ' 저장').click();
    await dialog.waitFor({ state: 'detached' });
    verifyText(fs.readFileSync(output, 'utf8'), format.toLowerCase());
  }
  await verifySqlHistory(page, pg);
  const [summary] = await invoke('list_dashboards', { projectId });
  const savedChart = await invoke('read_dashboard', { projectId, id: summary.id, revision: 1 });
  assert.deepEqual(savedChart.source, { kind: 'result' });
  assert.doesNotMatch(JSON.stringify(savedChart), /mask_email|hidden@mask\.invalid|visible-next|SELECT|••••/i);
  console.log(engine + ' masked native replies, query/script results, history privacy, search, relations, grid, record form, CSV and JSON passed' +
    (pg ? ' including blocked raw cell access, script export and all clipboard formats.' : '.'));
}

module.exports = { verify };
