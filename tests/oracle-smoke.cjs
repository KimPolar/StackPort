const assert = require('node:assert/strict');
const { saveDefaultSet } = require('./parameter-set-fixture.cjs');
const { verifySqlDocumentTabs } = require('./sql-document-tabs.cjs');
const { optInToSqlHistory } = require('./sql-history-opt-in.cjs');
const { execFileSync } = require('node:child_process');
const { randomBytes, randomUUID } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { chromium } = require(process.env.STACKPORT_PLAYWRIGHT_PATH || 'playwright');
const { chooseDatabase } = require('./database-picker.cjs');
const { comparison, range, sort, verifyGridFilter } = require('./relational-grid.cjs');
const { openFromObjectSearch } = require('./relational-object-search.cjs');
const { openFromValueSearch } = require('./relational-value-search.cjs');
const { verifyDefinitionPanel } = require('./relational-definition.cjs');
const { verifyDictionary } = require('./relational-dictionary.cjs');

const port = Number(process.env.STACKPORT_ORACLE_PORT);
const service = process.env.STACKPORT_ORACLE_SERVICE || 'FREEPDB1';
const sid = process.env.STACKPORT_ORACLE_TEST_SID;
const tcpsPort = Number(process.env.STACKPORT_ORACLE_TCPS_PORT);
const ca = process.env.STACKPORT_ORACLE_CA;
const tcpOnly = process.env.STACKPORT_ORACLE_TEST_TCP_ONLY === '1';
const run = randomBytes(6).toString('hex').toUpperCase();
const owner = 'SP_OWNER_' + run;
const reader = 'SP_READER_' + run;
const password = 'StackPortReader84Za';
const ownerPassword = 'StackPortOwner84Za';
const engine = 'Oracle Database';

async function verify(page, hiddenObject, exportFolder) {
  const errors = [];
  page.on('pageerror', error => errors.push(String(error)));
  page.setDefaultTimeout(15_000);
  const command = (name, args) => page.evaluate(({ name, args }) => window.__TAURI_INTERNALS__.invoke(name, args), { name, args });
  const project = await command('create_project', { name: 'Oracle 실제 서버 검증' });
  await page.reload();
  await page.getByLabel('프로젝트', { exact: true }).selectOption(project.id);
  await chooseDatabase(page, engine);
  const form = page.getByRole('dialog', { name: engine + ' 연결 추가', exact: true });
  await form.getByLabel('연결 이름').fill('계정 권한 검증');
  await form.getByLabel('호스트 이름 또는 IP').fill('localhost');
  await form.getByLabel('접속 대상 종류').selectOption('sid');
  assert.equal(await form.getByLabel('SID', { exact: true }).count(), 1);
  await form.getByLabel('접속 대상 종류').selectOption('service_name');
  await form.getByLabel('서비스 이름', { exact: true }).fill(service);
  await form.getByLabel('사용자 이름').fill(reader);
  await form.getByLabel('환경').selectOption('PROD');
  assert.equal(await form.getByLabel('전송 방식').inputValue(), 'tcps');
  if (tcpOnly) await form.getByLabel('전송 방식').selectOption('tcp');
  await form.getByLabel('포트').fill(String(tcpOnly ? port : tcpsPort));
  if (!tcpOnly) await form.getByLabel('CA 인증서 경로 (선택)').fill(ca);
  await form.getByRole('button', { name: '저장', exact: true }).click();
  await form.waitFor({ state: 'detached' });

  const explorer = page.getByRole('complementary', { name: '작업 공간 탐색기', exact: true });
  await explorer.getByRole('button', { name: engine + ' 계정 권한 검증 열기', exact: true }).waitFor();
  assert.equal(await explorer.getByRole('button', { name: '데이터베이스 연결 목록', exact: true }).getAttribute('aria-description'), '연결 1개');
  assert.equal(await explorer.getByRole('button', { name: engine, exact: true }).count(), 0);

  const [profile] = await command('list_oracle_profiles', { projectId: project.id });
  assert.doesNotMatch(JSON.stringify(profile), /password|StackPortReader/);
  const other = changes => command('create_oracle_profile', { projectId: project.id, input: { ...profile.settings, ...changes } });
  const open = (target, secret = password, confirmation = 'PROD') => command('open_oracle', { profileId: target.id, revision: target.revision, password: secret, confirmation });
  await assert.rejects(open(profile, password, ''), /PROD/);
  await assert.rejects(open(profile, 'Incorrect85Z'), /암호/);
  if (!tcpOnly) {
    await assert.rejects(open(await other({ name: '미등록 CA', ca_path: null })), /TCPS/);
    await assert.rejects(open(await other({ name: '호스트 이름 불일치', host: '127.0.0.1' })), /TCPS/);
    const tcp = await open(await other({ name: 'TCP', transport: 'tcp', port, ca_path: null }));
    try { assert.match(tcp.version, /^\d+[.]/); }
    finally { await command('close_oracle', { id: tcp.id }); }
  }
  if (sid) {
    const instance = await open(await other({ name: 'SID', target: 'sid', service: sid,
      username: 'C##SP_SID_' + run, transport: 'tcp', port, ca_path: null }));
    try { assert.match(instance.version, /^\d+[.]/); }
    finally { await command('close_oracle', { id: instance.id }); }
  }
  const session = await open(profile);
  assert.equal(session.database.toUpperCase(), service.toUpperCase());
  const { id } = session;
  let catalogCountForReader;
  try {
    const schemas = await command('oracle_schemas', { id, search: 'sp_owner_', page: 0 });
    assert.deepEqual(schemas.items, [owner]);
    assert.deepEqual((await command('oracle_schemas', { id, search: '%', page: 0 })).items, []);
    await verifyOracleExecution(command, id);
    const catalog = (await command('oracle_objects', { id, schema: owner, search: '', page: 0 })).items;
    catalogCountForReader = catalog.length;
    const objects = catalog.filter(item => ['Daily Summary', 'Order Daily', 'Recent View'].includes(item.name));
    assert.deepEqual(objects.map(item => [item.name, item.kind]), [
      ['Daily Summary', 'materialized_view'], ['Order Daily', 'table'], ['Recent View', 'view'],
    ]);
    const childId = catalog.find(item => item.name === 'Diagram Child').id;
    const diagram = (schema, object = null) => command('oracle_schema_diagram', { id, schema, object });
    const connected = await diagram(owner, childId);
    assert.deepEqual(connected.map(item => [item.source.schema, item.source.name]), [
      [owner, 'Diagram Child'], [reader, 'Diagram Parent'],
    ]);
    const [child, parent] = connected;
    assert.deepEqual(parent.columns.slice(0, 2).map(column => [column.name, column.primary_key_position, column.declared_type]),
      [['TENANT', 1, 'NUMBER(3,0)'], ['REVISION', 2, 'NUMBER(4,0)']]);
    assert.equal(parent.columns.find(column => column.name === 'CODE').identity, 'always');
    const label = parent.columns.find(column => column.name === 'LABEL');
    assert.equal(label.default_sql, "'pending'");
    assert.equal(label.comment, '계정 메모');
    assert.deepEqual(parent.constraints.find(rule => rule.name === 'UQ_DIAGRAM_CODE').columns, ['CODE']);
    assert.match(parent.constraints.find(rule => rule.name === 'CK_DIAGRAM_LABEL').expression, /LENGTH/i);
    assert.deepEqual(parent.indexes.map(index => index.name), ['IX_DIAGRAM_LABEL']);
    const cross = child.foreign_keys.filter(key => key.name === 'FK_DIAGRAM_PARENT');
    assert.deepEqual(cross.map(key => [key.sequence, key.target_table, key.from_column, key.to_column, key.on_delete]), [
      [0, parent.name, 'TENANT_REF', 'TENANT', 'SET NULL'], [1, parent.name, 'REVISION_REF', 'REVISION', 'SET NULL'],
    ]);
    assert.deepEqual(child.reference_states[cross[0].id], { disabled: false, validated: false, unmodeled: true });
    const ordinary = child.foreign_keys.find(key => key.name === 'FK_DIAGRAM_CODE');
    assert.deepEqual(child.reference_states[ordinary.id], { disabled: false, validated: true });
    const restricted = child.foreign_keys.find(key => key.name === 'FK_DIAGRAM_PRIVATE');
    assert.match(restricted.target_table, /^missing:/);
    assert.equal(restricted.to_column, null);
    assert.equal(child.reference_states[restricted.id].disabled, true);
    assert.doesNotMatch(JSON.stringify(await diagram(owner)), /Recent View|Daily Summary|HIDDEN_DATA/);
    assert.ok((await diagram(reader, parent.id)).some(item => item.id === childId), 'Incoming cross-schema key must be visible.');
    await verifyOracleRelations(command, id, childId, parent.id, hiddenObject);
    const readOnlyBaseline = await command('oracle_model_baseline', { id, projectId: profile.project_id, schema: owner });
    assert.deepEqual(readOnlyBaseline.tables, await diagram(owner));
    assert.equal(readOnlyBaseline.scope, null);
    const ownedBaseline = await command('oracle_model_baseline', { id, projectId: profile.project_id, schema: reader });
    assert.ok(ownedBaseline.scope.occupied_objects.includes('Diagram Parent'));
    assert.match(ownedBaseline.fingerprint, /^[a-f0-9]{64}$/);
    await verifyOracleModelDefault(command, id, profile.project_id, ownedBaseline);
    await assert.rejects(command('oracle_model_baseline', { id, projectId: randomUUID(), schema: owner }), /같은 프로젝트/);
    await assert.rejects(diagram(owner, hiddenObject), /찾을 수 없습니다/);
    const table = objects[1].id;
    const definition = object => command('oracle_definition', { id, object });
    await assert.rejects(definition(table), /메타데이터 권한/);
    await assert.rejects(definition(hiddenObject), /공개되지/);
    const search = (overrides = {}) => command('oracle_search_objects', { id, input: {
      schema: null, field: 'name', kind: null, term: 'order daily', page: 0, ...overrides,
    } });
    assert.deepEqual((await search()).items.map(row => [row.schema, row.kind]), [
      [owner, 'table'], [reader, 'view'],
    ]);
    assert.deepEqual((await search({ schema: owner })).items.map(row => row.id), [table]);
    const resolve = (schema, name) => command('oracle_resolve_catalog_object', { id, profileId: profile.id, schema, name });
    assert.equal((await resolve(owner, 'Order Daily')).id, table);
    assert.equal((await resolve(reader, 'Order Daily')).kind, 'view');
    assert.equal((await resolve(owner, 'Daily Summary')).kind, 'materialized_view');
    await assert.rejects(resolve(owner, 'ORDER DAILY'), /찾을 수 없거나/);
    assert.deepEqual((await search({ schema: owner, kind: 'view' })).items, []);
    assert.deepEqual((await search({ schema: owner, kind: 'materialized_view', term: '' })).items
      .map(row => row.name), ['Daily Summary']);
    assert.deepEqual((await search({ term: 'hidden_data' })).items, []);
    assert.deepEqual((await search({ field: 'column', term: '%_' })).items
      .map(row => [row.schema, row.name]), [[reader, 'Order Daily']]);
    const data = (object, page, clauses) => command('oracle_data', { id, object, page, clauses });
    const columns = await command('oracle_columns', { id, object: table });
    assert.equal(columns.items.find(column => column.name === 'EXACT_VALUE').data_type, 'NUMBER(30,6)');
    const first = await data(table, 0);
    assert.equal(first.rows.length, 50);
    assert.equal(first.stable_order, true);
    assert.equal(first.has_next, true);
    assert.equal(first.rows[0][1].text, '9223372036854775747');
    assert.equal(first.rows[0][2].text, '123456789012345678901234.567891');
    assert.deepEqual(first.rows[0][3], { text: '00FFA1', encoding: 'hex', bytes: 3, truncated: false });
    assert.equal(first.rows[0][4].text, '한'.repeat(255) + '🚀');
    assert.equal(first.rows[0][4].truncated, true);
    assert.equal(first.rows[0][5].text, '2026-09-18T04:12:33.123456');
    assert.deepEqual(first.rows[0][6], { text: 'a'.repeat(256), encoding: 'utf8', bytes: null, truncated: true });
    assert.equal(first.rows[0][7].text, '00FF11');
    assert.equal(first.rows[1][3], null);
    const next = await data(table, 1);
    assert.equal(next.rows.length, 11);
    assert.equal(next.rows[0][1].text, '9223372036854775797');
    assert.equal(next.has_next, false);
    assert.equal((await data(objects[0].id, 0)).rows[0][1].text, '61');
    assert.equal((await data(objects[2].id, 0)).stable_order, false);
    await assert.rejects(data(objects[2].id, 1), /기본 키/);
    await assert.rejects(data(hiddenObject, 0), /공개되지/);
    const typed = {
      filters: [comparison('EXACT_VALUE', 'eq', '123456789012345678901234.567891'),
        range('LOGGED_AT', '2026-09-18T04:12:33.123455', '2026-09-18T04:12:33.123457')],
      conjunction: 'all',
      sort: [sort('PAYLOAD', 'asc', 'last'), sort('ID', 'desc')],
    };
    const sorted = await data(table, 0, typed);
    assert.equal(sorted.rows[0][1].text, '9223372036854775747');
    assert.equal(sorted.rows[1][1].text, '9223372036854775807');
    assert.equal(sorted.has_next, true);
    assert.match(sorted.query_sql, /NULLS LAST/);
    assert.doesNotMatch(sorted.query_sql, /123456789012345678901234/);
    assert.equal((await data(table, 1, typed)).rows.length, 11);
    const found = await data(table, 0, {
      filters: [{ column: 'LONG_NOTE', condition: { kind: 'contains', value: 'a'.repeat(200) } }],
      conjunction: 'all', sort: [],
    });
    assert.equal(found.rows.length, 1);
    assert.equal(found.rows[0][1].text, '9223372036854775747');
    await verifyExports(command, id, profile, exportFolder, catalog, hiddenObject);
  } finally { await command('close_oracle', { id }); }
  await assert.rejects(command('oracle_schemas', { id, search: '', page: 0 }), /닫혔습니다/);
  const owned = await open(await other({ name: '소유자 정의 확인', username: owner }), ownerPassword);
  try {
    const objects = await command('oracle_objects', { id: owned.id, schema: owner, search: '', page: 0 });
    const child = objects.items.find(object => object.name === 'Diagram Child');
    assert.deepEqual(await command('oracle_relations', { id: owned.id, object: child.id }), [],
      'REFERENCES alone must not permit row navigation.');
    const definition = async name => command('oracle_definition', { id: owned.id,
      object: objects.items.find(object => object.name === name).id });
    const table = await definition('Order Daily');
    assert.match(table, /CREATE TABLE\s+"SP_OWNER_[A-F0-9]+"\."Order Daily"/);
    assert.match(table, /PRIMARY KEY\s*\("TENANT",\s*"ID"\)/);
    assert.match(await definition('Recent View'), /VIEW\s+"SP_OWNER_[A-F0-9]+"\."Recent View"/);
    assert.match(await definition('Daily Summary'), /CREATE MATERIALIZED VIEW\s+"SP_OWNER_[A-F0-9]+"\."Daily Summary"/);
  } finally { await command('close_oracle', { id: owned.id }); }

  const workspace = page.getByRole('region', { name: engine + ' 작업 공간', exact: true });
  await workspace.getByRole('button', { name: engine + ' 연결', exact: true }).click();
  const login = page.getByRole('dialog', { name: engine + ' 연결', exact: true });
  await login.getByLabel(engine + ' 암호').fill(password);
  assert.equal(await login.getByRole('button', { name: '연결', exact: true }).isEnabled(), false);
  await login.getByLabel('운영 환경 확인').fill('PROD');
  await login.getByRole('button', { name: '연결', exact: true }).click();
  await login.waitFor({ state: 'detached' });
  const schemas = workspace.getByRole('region', { name: engine + ' 스키마 목록', exact: true });
  await schemas.getByRole('searchbox').fill(owner);
  await schemas.getByRole('button', { name: '검색', exact: true }).click();
  await schemas.getByRole('button', { name: owner, exact: true }).click();
  await openFromValueSearch(page, workspace, engine, {
    schema: owner, table: 'Order Daily', column: 'ID', term: '9223372036854775807',
    keys: [['TENANT', '1'], ['ID', '9223372036854775807']],
  });
  const detail = await openFromObjectSearch(page, workspace, engine, {
    schema: owner, name: 'Order Daily', kind: '테이블', term: 'logged_at', field: 'column',
  });
  await detail.getByRole('button', { name: '데이터', exact: true }).click();
  const grid = detail.getByRole('table', { name: engine + ' 데이터 미리보기', exact: true });
  await grid.getByText('9223372036854775747', { exact: true }).waitFor();
  await detail.getByRole('button', { name: '다음 데이터 페이지', exact: true }).click();
  await grid.getByText('9223372036854775797', { exact: true }).waitFor();
  await verifyGridFilter(page, detail, grid, 'ID', '9223372036854775747');
  const exportedFile = path.join(exportFolder, 'filtered-ui.json');
  await detail.getByRole('button', { name: '결과 내보내기', exact: true }).click();
  const exportDialog = page.getByRole('dialog', { name: '결과 내보내기', exact: true });
  await exportDialog.getByLabel('파일 형식').selectOption('JSON');
  await exportDialog.getByLabel('새 JSON 파일 경로', { exact: true }).fill(exportedFile);
  await exportDialog.getByRole('button', { name: 'JSON 저장', exact: true }).click();
  await exportDialog.waitFor({ state: 'detached' });
  await detail.getByRole('status').getByText(/JSON 저장 완료 · 1행/).waitFor();
  const [exportedRow] = JSON.parse(fs.readFileSync(exportedFile, 'utf8')).rows;
  assert.equal(exportedRow[1], '9223372036854775747');
  assert.equal(exportedRow[4], '한'.repeat(255) + '🚀next');
  assert.deepEqual(exportedRow.slice(6), ['a'.repeat(700), '00FF11']);
  await detail.getByRole('button', { name: '열 구조', exact: true }).click();
  await detail.getByRole('table', { name: engine + ' 열 구조', exact: true }).getByText('NUMBER(30,6)', { exact: true }).waitFor();
  await verifyDictionary(page, workspace, engine, { columns: ['EXACT_VALUE', 'NUMBER(30,6)'],
    metadata: /주문 사전 검증[\s\S]*new order/, absent: /HIDDEN_DATA|9223372036854775807/i, allObjects: catalogCountForReader });
  await workspace.getByRole('button', { name: 'Daily Summary 구체화 뷰', exact: true }).click();
  await grid.getByText('61', { exact: true }).waitFor();
  await detail.getByRole('button', { name: '정의 SQL', exact: true }).click();
  await detail.getByRole('alert').filter({ hasText: '메타데이터 권한' }).waitFor();
  const ownView = await openFromObjectSearch(page, workspace, engine, {
    schema: reader, name: 'Order Daily', kind: '뷰', term: '%_', field: 'column',
  });
  const ownDefinition = await verifyDefinitionPanel(page, ownView, engine);
  assert.match(ownDefinition, /"X%_Y"/);
  assert.match(ownDefinition, /"한글 정의"/);
  const observer = await open(profile);
  try {
    await verifyOracleBindings(command, observer.id);
    await verifyOracleEditor(workspace, command, observer.id);
  }
  finally { await command('close_oracle', { id: observer.id }); }
  await ownView.getByRole('heading', { name: 'Order Daily', exact: true }).waitFor();
  await workspace.getByRole('button', { name: engine + ' 연결 끊기', exact: true }).click();
  await detail.waitFor({ state: 'detached' });
  assert.deepEqual(errors, []);
}

const executionFixture = `${owner}."Execution Fixture"`;

function oracleQuery(command, id, sql, requestId = randomUUID(), confirmation = 'PROD') {
  return command('run_oracle_query', { id, requestId, input: { sql, first_line: 1, cursor_byte: null, confirmation } });
}

async function verifyOracleExecution(command, id) {
  const query = (sql, requestId) => oracleQuery(command, id, sql, requestId);
  await assert.rejects(oracleQuery(command, id, 'BEGIN NULL; END;\n/', randomUUID(), ''), /PROD/);
  const values = async () => {
    const result = await query(`SELECT id FROM ${executionFixture} ORDER BY id;`);
    assert.equal(result.status, 'succeeded', JSON.stringify(result.error));
    return result.statements[0].data.rows.map(row => row[0].text);
  };
  const requestId = randomUUID();
  const result = await query(`
SELECT q'[한글;'🚀]' AS greeting, 12345678901234567890123456789012345678 AS exact_no,
       HEXTORAW('00FF11') AS payload, CAST(NULL AS NUMBER) AS missing FROM dual;
BEGIN
  INSERT INTO ${executionFixture} VALUES (3);
END;
/
SELECT id FROM ${executionFixture};
INSERT INTO ${executionFixture} VALUES (4);
`, requestId);
  assert.equal(result.status, 'succeeded', JSON.stringify(result.error));
  assert.equal(result.statements.length, 4);
  assert.equal(result.transaction, 'rolled_back');
  assert.equal(result.statements[3].rows_affected, 1);
  assert.equal(result.statements[2].data.rows[0][0].text, '3');
  const row = result.statements[0].data.rows[0];
  assert.deepEqual(row.slice(0, 2).map(cell => cell.text), ["한글;'🚀", '12345678901234567890123456789012345678']);
  assert.deepEqual(row[2], { text: '00FF11', encoding: 'hex', bytes: 3, truncated: false });
  assert.equal(row[3], null);
  assert.deepEqual(await values(), []);
  const audit = (await command('list_audit_events', {})).events.find(event => event.correlation_id === requestId);
  assert.equal(audit.operation, 'oracle.sql.execute');
  assert.equal(audit.outcome, 'succeeded');
  assert.doesNotMatch(JSON.stringify(audit), /Execution Fixture|SELECT/);

  const failure = await query(`INSERT INTO ${executionFixture} VALUES (11);
COMMIT;
BEGIN
  RAISE_APPLICATION_ERROR(-20029, 'script failed after commit');
END;
/
INSERT INTO ${executionFixture} VALUES (12);`);
  assert.equal(failure.status, 'failed');
  assert.equal(failure.statements.length, 2);
  assert.equal(failure.error.line, 3);
  assert.equal(failure.error.code, 20029);
  assert.deepEqual(await values(), ['11']);

  const lob = await query(`SELECT note, payload FROM ${owner}."Export Fixture" WHERE id = 121;`);
  assert.equal(lob.status, 'succeeded', JSON.stringify(lob.error));
  const [characters, binary] = lob.statements[0].data.rows[0];
  assert.deepEqual(characters, { text: 'a'.repeat(2048), encoding: 'utf8', bytes: null, truncated: true });
  assert.equal(binary.bytes, 256 * 280);
  assert.equal(binary.text.length, 2048);
  assert.equal(binary.truncated, true);
  const more = await query('SELECT LEVEL AS n FROM dual CONNECT BY LEVEL <= 140;');
  assert.equal(more.statements[0].data.rows_received, 140);
  assert.equal(more.statements[0].data.rows.length, 100);
  const inline = await query(`WITH FUNCTION script_value RETURN NUMBER IS
BEGIN RETURN 71; END;
SELECT script_value() AS n FROM dual; -- end
/`);
  assert.equal(inline.status, 'succeeded', JSON.stringify(inline.error));
  assert.equal(inline.statements[0].data.rows[0][0].text, '71');

  const timed = await query(`INSERT INTO ${executionFixture} VALUES (16);
BEGIN SYS.DBMS_SESSION.SLEEP(12); END;
/
COMMIT;`);
  assert.equal(timed.status, 'timed_out', JSON.stringify(timed));
  assert.equal(timed.statements.length, 1);
  assert.deepEqual(await values(), ['11']);
}

async function verifyOracleEditor(workspace, command, observerId) {
  const mode = workspace.getByRole('group', { name: engine + ' 작업 보기' });
  await mode.getByRole('button', { name: 'SQL 편집기', exact: true }).click();
  const pane = workspace.getByRole('region', { name: 'Oracle SQL 편집기', exact: true });
  const editor = pane.getByRole('textbox', { name: 'Oracle SQL 문장', exact: true });
  const results = pane.getByRole('region', { name: 'Oracle 실행 결과', exact: true });
  const grid = results.getByRole('table', { name: 'Oracle SQL 결과 표', exact: true });
  const entire = pane.getByRole('button', { name: '전체 실행', exact: true });
  await editor.fill("SELECT q'[먼저;]' AS marker FROM dual;\nSELECT q'{다음;}' AS marker FROM dual;");
  await entire.click();
  await grid.getByText('먼저;', { exact: true }).waitFor();
  await results.getByRole('combobox', { name: '문장 결과' }).selectOption('1');
  await grid.getByText('다음;', { exact: true }).waitFor();
  await editor.press('Control+Home');
  await editor.press('Control+Enter');
  await grid.getByText('먼저;', { exact: true }).waitFor();
  assert.equal(await results.getByRole('combobox', { name: '문장 결과' }).count(), 0);
  await editor.press('Control+End');
  await editor.press('Shift+Home');
  await pane.getByRole('button', { name: '선택 실행', exact: true }).click();
  await grid.getByText('다음;', { exact: true }).waitFor();

  await verifyBindForm(pane, editor, grid);

  await editor.fill(`INSERT INTO ${executionFixture} VALUES (13);
COMMIT;
BEGIN SYS.DBMS_SESSION.SLEEP(12); END;
/
INSERT INTO ${executionFixture} VALUES (14);
COMMIT;`);
  await entire.click();
  const production = pane.getByRole('dialog', { name: '운영 SQL 실행 검토', exact: true });
  await production.getByLabel('운영 환경 확인', { exact: true }).fill('PROD');
  await production.getByRole('button', { name: 'SQL 실행', exact: true }).click();
  const cancel = pane.getByRole('button', { name: '실행 중단', exact: true });
  await cancel.waitFor();
  const started = performance.now();
  let running = false;
  while (performance.now() - started < 7000) {
    const marker = await oracleQuery(command, observerId, `SELECT id FROM ${executionFixture} WHERE id = 13;`);
    assert.equal(marker.status, 'succeeded', JSON.stringify(marker.error));
    if (marker.statements[0].data.rows_received === 1) { running = true; break; }
    await new Promise(resolve => setTimeout(resolve, 150));
  }
  assert.ok(running, 'The server must commit the marker before cancellation.');
  await cancel.click();
  await results.getByRole('status').waitFor({ timeout: 25000 });
  assert.match(await results.getByRole('status').innerText(), /실행 중단/);
  const check = `SELECT id FROM ${executionFixture} WHERE id IN (13, 14) ORDER BY id;`;
  await editor.fill(check);
  await entire.click();
  await grid.getByText('13', { exact: true }).waitFor();
  assert.equal(await grid.getByText('14', { exact: true }).count(), 0);
  await mode.getByRole('button', { name: '객체 탐색', exact: true }).click();
  await mode.getByRole('button', { name: 'SQL 편집기', exact: true }).click();
  assert.equal(await editor.inputValue(), check);
  await mode.getByRole('button', { name: '객체 탐색', exact: true }).click();
}

async function verifyBindForm(pane, editor, grid) {
  await optInToSqlHistory(pane.page());
  await editor.fill("SELECT q'[건너뛸 :x]' AS marker FROM dual;\nSELECT :input || :INPUT AS marker FROM dual;");
  const openBindings = async () => {
    await editor.press('Control+End');
    await editor.press('Shift+Home');
    await pane.getByRole('button', { name: '선택 실행', exact: true }).click();
  };
  await openBindings();
  const binding = pane.page().getByRole('dialog', { name: 'Oracle SQL 바인드 변수', exact: true });
  const field = binding.getByLabel(':INPUT 값', { exact: true });
  await field.fill("fixture-hidden-oracle-value");
  await binding.getByLabel(':INPUT 값 숨기기', { exact: true }).check();
  assert.equal(await field.getAttribute('type'), 'password');
  assert.equal(await binding.getByRole('group', { name: ':INPUT', exact: true }).count(), 1);
  const sets = await saveDefaultSet(binding, 'Oracle 바인드');
  await binding.getByRole('button', { name: '취소', exact: true }).click();
  await openBindings();
  await sets.getByText('숨김 값은 다시 입력하세요.', { exact: true }).waitFor();
  assert.equal(await field.inputValue(), '');
  assert.equal(await field.getAttribute('type'), 'password');
  assert.equal(await binding.getByRole('button', { name: '매개변수로 실행', exact: true }).isEnabled(), false);
  await field.fill("한글'");
  await binding.getByRole('button', { name: '매개변수로 실행', exact: true }).click();
  await binding.waitFor({ state: 'detached' });
  await grid.getByText("한글'한글'", { exact: true }).waitFor();
  const page = pane.page();
  await page.getByRole('button', { name: '최근 SQL', exact: true }).click();
  const history = page.getByRole('dialog', { name: '최근 SQL', exact: true });
  await history.getByRole('button', { name: 'SQL 원문 표시', exact: true }).click();
  assert.equal(await history.getByLabel('실행한 SQL 원문', { exact: true }).textContent(), "SELECT :input || :INPUT AS marker FROM dual;");
  await history.getByRole('button', { name: '닫기', exact: true }).click();
  await history.waitFor({ state: 'detached' });
}

async function verifyMockBindEditor(page) {
  page.setDefaultTimeout(15_000);
  const project = await page.evaluate(() => window.__TAURI_INTERNALS__.invoke('create_project', { name: 'Oracle 바인드 입력 검증' }));
  await assert.rejects(page.evaluate(() => window.__TAURI_INTERNALS__.invoke('oracle_schema_diagram', {
    id: 'missing-oracle-fixture', schema: 'SP_FIXTURE', object: null,
  })), /Oracle 연결이 닫혔습니다/);
  await assert.rejects(page.evaluate(projectId => window.__TAURI_INTERNALS__.invoke('oracle_model_baseline', {
    id: 'missing-oracle-fixture', projectId, schema: 'SP_FIXTURE',
  }), project.id), /Oracle 연결이 닫혔습니다/);
  await page.reload();
  await page.getByLabel('프로젝트', { exact: true }).selectOption(project.id);
  await page.evaluate(projectId => {
    const bridge = window.__TAURI_INTERNALS__;
    const fetchNative = window.fetch.bind(window);
    let modelApplied = false;
    const source = { sql: 'SELECT :input || :INPUT AS marker FROM dual;', first_line: 2, cursor_byte: null };
    const check = args => {
      if (args.id !== 'oracle-fixture' || Object.entries(source).some(([key, value]) => args.input[key] !== value)) {
        throw new Error('Invalid Oracle selection scope');
      }
    };
    const commands = {
      oracle_credential_status: () => ({ supported: true, stored: false, usable: false }),
      open_oracle: ({ password, useSavedPassword, rememberPassword, confirmation }) => {
        if (password !== 'synthetic-local-fixture' || useSavedPassword !== false || rememberPassword !== true || confirmation !== 'PROD') {
          throw new Error('Expected the entered password and explicit storage request');
        }
        return { id: 'oracle-fixture', database: 'FREEPDB1', version: 'fixture', credential_warning: '검증용 암호 저장 오류' };
      },
      oracle_schemas: () => ({ items: ['SP_FIXTURE', 'SP_ARCHIVE'], has_next: false }),
      oracle_objects: ({ schema }) => ({ items: schema === 'SP_FIXTURE'
        ? [{ id: 42, schema, name: 'Order Detail', kind: 'table' }]
        : [{ id: 56, schema, name: 'Order Header', kind: 'table' }], has_next: false }),
      oracle_columns: ({ object }) => ({ items: object === 56 ? [
        { name: 'REVISION', data_type: 'NUMBER(4,0)', nullable: false, identity: false },
      ] : [], has_next: false }),
      oracle_schema_diagram: ({ id, schema, object }) => {
        if (id !== 'oracle-fixture' || schema !== 'SP_FIXTURE' || (object !== 42 && object !== null)) throw new Error('Wrong Oracle ERD scope');
        const column = (name, primary_key_position = 0) => ({ name, declared_type: 'NUMBER(4,0)', primary_key_position });
        const table = (id, schema, name, columns, foreign_keys = [], reference_states) =>
          ({ id, name: String(id), source: { schema, name }, label: '"' + schema + '"."' + name + '"', columns, foreign_keys, reference_states });
        const link = (id, sequence, from_column, to_column, target_table, name) =>
          ({ id, sequence, from_column, to_column, target_table, name, on_delete: 'SET NULL', on_update: 'NO ACTION' });
        const child = table(42, schema, 'Order Detail', [column('REVISION_REF'), column('TENANT_REF'), column('PRIVATE_REF'), column('CODE_REF')], [
          link(1, 1, 'REVISION_REF', 'REVISION', '56', 'FK_ARCHIVE'), link(1, 0, 'TENANT_REF', 'TENANT', '56', 'FK_ARCHIVE'),
          link(2, 0, 'PRIVATE_REF', null, 'missing:2', 'FK_PRIVATE'), link(3, 0, 'CODE_REF', 'CODE', '56', 'FK_CODE'),
        ], { 1: { disabled: false, validated: false, unmodeled: true }, 2: { disabled: true, validated: false }, 3: { disabled: false, validated: true } });
        const parent = table(56, 'SP_ARCHIVE', 'Order Header', [
          column('REVISION', 2), column('TENANT', 1), { ...column('CODE'), not_null: true, identity: 'always' },
          { ...column('LABEL'), declared_type: 'VARCHAR2(40 CHAR)', default_sql: "q'[O'Brien]'", comment: '계정 메모' },
        ]);
        parent.constraints = [{ kind: 'unique', name: 'UQ_CODE', columns: ['CODE'] },
          { kind: 'check', name: 'CK_LABEL', expression: 'LENGTH("LABEL") <= 40' }];
        parent.indexes = [{ name: 'IX_LABEL', unique: false, columns: [{ column: 'LABEL', descending: false }] }];
        return [child, parent,
          ...(object === null ? [table(92, schema, 'Standalone', [column('ID', 1)])] : [])];
      },
      oracle_model_baseline: args => {
        if (args.id !== 'oracle-fixture' || args.projectId !== projectId || args.schema !== 'SP_ARCHIVE') {
          throw new Error('Wrong Oracle comparison scope');
        }
        const tables = commands.oracle_schema_diagram({ id: args.id, schema: 'SP_FIXTURE', object: 42 });
        const label = tables[1].columns.find(column => column.name === 'LABEL');
        label.comment = 'DB에서 수정한 메모';
        label.default_sql = modelApplied ? "q'[O'Brien]'" : "'DB 기본값'";
        tables[1].indexes[0].columns[0].descending = true;
        tables[1].ordinary_table = true;
        return { tables, fingerprint: (modelApplied ? 'e' : 'f').repeat(64), scope: {
          occupied_objects: ['Order Header'], occupied_indexes: ['IX_LABEL'], occupied_constraints: ['UQ_CODE', 'CK_LABEL'],
          protected_indexes: {}, hidden_columns: {},
        } };
      },
      preview_oracle_model_changes: ({ id, projectId: project, schema, fingerprint, document, changes }) => {
        const header = document.entities.find(entity => entity.name === 'Order Header');
        const label = header.columns.find(column => column.name === 'LABEL');
        if (id !== 'oracle-fixture' || project !== projectId || schema !== 'SP_ARCHIVE' || fingerprint !== 'f'.repeat(64)
            || changes.length !== 1 || changes[0].operation !== 'change_default' || changes[0].entity !== header.id
            || changes[0].column !== label.id || label.default_sql !== "q'[O'Brien]'") throw new Error('Invalid Oracle change request');
        return 'ALTER TABLE "SP_ARCHIVE"."Order Header" MODIFY ("LABEL" DEFAULT q\'[O\'Brien]\');\n';
      },
      review_oracle_model_changes: args => {
        const pending = args.changes.find(change => change.operation === 'change_default');
        const index = args.changes.find(change => change.operation === 'set_index');
        if (modelApplied || args.changes.length !== 2 || !pending || !index?.replace || index.entity !== pending.entity) {
          throw new Error('Expected an Oracle default change and index replacement');
        }
        const sql = commands.preview_oracle_model_changes({ ...args, changes: [pending] });
        return { token: 'oracle-model-review', objects: ['Order Header'], statements: 3, requires_production_confirmation: true,
          sql: sql + 'DROP INDEX "SP_ARCHIVE"."IX_LABEL";\nCREATE INDEX "SP_ARCHIVE"."IX_LABEL" ON "SP_ARCHIVE"."Order Header" ("LABEL" ASC);\n' };
      },
      apply_oracle_model_sync: ({ id, token, confirmed, production }) => {
        if (modelApplied || id !== 'oracle-fixture' || token !== 'oracle-model-review' || !confirmed || production !== 'PROD') {
          throw new Error('Invalid Oracle model application confirmation');
        }
        modelApplied = true;
        return { audit_warning: false, statements: [
          { position: 1, table: 'Order Header', operation: '기본값 변경', status: 'applied', detail: null },
          { position: 2, table: 'Order Header', operation: '인덱스 삭제', status: 'rejected', detail: 'Oracle이 DDL 실행을 거부했습니다. 서버 오류 ORA-00054' },
          { position: 3, table: 'Order Header', operation: '인덱스 생성', status: 'skipped', detail: null },
        ] };
      },
      cancel_oracle_model_sync: () => null,
      oracle_pump_capabilities: () => ({ directories: [], create_table: false, checksum_supported: false }),
      close_oracle: () => null,
      oracle_query_parameters: args => {
        check(args);
        if (args.withScope !== true) throw new Error('Expected Oracle parameter scope');
        return { parameters: ['INPUT'], parameter_scope: 'a'.repeat(64) };
      },
      run_oracle_query: args => {
        check(args);
        const [{ name, kind, value, masked }] = args.input.parameters;
        if (name !== 'INPUT' || kind !== 'text' || value !== "한글'" || !masked || args.input.parameters.length !== 1) {
          throw new Error('Invalid Oracle binding');
        }
        return {
          status: 'succeeded', elapsed_ms: 50, transaction: 'rolled_back', statements: [{ line: 2, data: {
            columns: [{ name: 'MARKER', data_type: 'VARCHAR2' }], rows_received: 1, more_columns: false,
            rows: [[{ text: value + value, encoding: 'utf8', bytes: null, truncated: false }]],
          } }],
        };
      },
    };
    const routes = new Map(Object.entries(commands).map(([name, handle]) => [bridge.convertFileSrc(name, 'ipc'), handle]));
    window.fetch = async (resource, options) => {
      if (!routes.has(resource)) return fetchNative(resource, options);
      try {
        return Response.json(routes.get(resource)(JSON.parse(options.body)), { headers: { 'Tauri-Response': 'ok' } });
      } catch (error) {
        return Response.json(error.message, { headers: { 'Tauri-Response': 'error' } });
      }
    };
  }, project.id);
  await chooseDatabase(page, engine);
  const profile = page.getByRole('dialog', { name: engine + ' 연결 추가', exact: true });
  await profile.getByLabel('연결 이름').fill('Oracle 편집기 픽스처');
  await profile.getByLabel('호스트 이름 또는 IP').fill('127.0.0.1');
  await profile.getByLabel('서비스 이름', { exact: true }).fill('FREEPDB1');
  await profile.getByLabel('사용자 이름').fill('SP_FIXTURE');
  await profile.getByLabel('환경').selectOption('PROD');
  await profile.getByRole('button', { name: '저장', exact: true }).click();
  await profile.waitFor({ state: 'detached' });
  const workspace = page.getByRole('region', { name: engine + ' 작업 공간', exact: true });
  await workspace.getByRole('button', { name: engine + ' 연결', exact: true }).click();
  const login = page.getByRole('dialog', { name: engine + ' 연결', exact: true });
  await login.getByLabel(engine + ' 암호', { exact: true }).fill('synthetic-local-fixture');
  await login.getByPlaceholder('PROD', { exact: true }).fill('PROD');
  await login.getByLabel('연결 성공 후 Windows에 암호 저장', { exact: true }).check();
  await login.getByRole('button', { name: '연결', exact: true }).click();
  await login.waitFor({ state: 'detached' });
  await workspace.getByRole('status').getByText('검증용 암호 저장 오류', { exact: true }).waitFor();
  await verifyMockDiagram(page, workspace);
  await workspace.getByRole('button', { name: 'SQL 편집기', exact: true }).click();
  await verifySqlDocumentTabs(page, workspace, 'Oracle SQL 문장');
  const pane = workspace.getByRole('region', { name: 'Oracle SQL 편집기', exact: true });
  const editor = pane.getByRole('textbox', { name: 'Oracle SQL 문장', exact: true });
  await editor.fill("<<control>>\nBEGIN\n  NULL;\nEND;\n/");
  await pane.getByRole('button', { name: '전체 실행', exact: true }).click();
  const risk = page.getByRole('dialog', { name: '운영 SQL 실행 검토', exact: true });
  await risk.getByText('2줄 · BEGIN', { exact: true }).waitFor();
  await risk.getByRole('button', { name: '취소', exact: true }).click();
  await risk.waitFor({ state: 'detached' });
  await verifyBindForm(pane, editor,
    pane.getByRole('table', { name: 'Oracle SQL 결과 표', exact: true }));
  await verifyMockModelImport(page, workspace);
}

async function verifyMockDiagram(page, workspace) {
  await workspace.getByRole('button', { name: 'SP_FIXTURE', exact: true }).click();
  await workspace.getByRole('button', { name: 'Order Detail 테이블', exact: true }).click();
  await workspace.getByRole('button', { name: '관계도', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Oracle 관계도', exact: true });
  const tables = dialog.getByRole('complementary', { name: '관계도 테이블 목록' });
  const scope = dialog.getByLabel('관계도 조회 범위', { exact: true });
  const child = '"SP_FIXTURE"."Order Detail"';
  const parent = '"SP_ARCHIVE"."Order Header"';
  await tables.getByRole('button', { name: child, exact: true, pressed: true }).waitFor();
  assert.equal(await scope.inputValue(), 'table');
  await dialog.getByText('FK_ARCHIVE', { exact: true }).click();
  assert.deepEqual(await dialog.locator('.erd-relations details[open] li').allTextContents(),
    ['TENANT_REF → TENANT', 'REVISION_REF → REVISION']);
  await dialog.getByText('미검증', { exact: true }).waitFor();
  await dialog.getByText('비활성', { exact: true }).waitFor();
  await scope.selectOption('schema');
  await tables.getByRole('button', { name: '"SP_FIXTURE"."Standalone"', exact: true }).waitFor();
  await scope.selectOption('table');
  await dialog.getByRole('button', { name: '스키마 분석', exact: true }).click();
  const analysis = page.getByRole('dialog', { name: '스키마 분석', exact: true });
  await analysis.getByText('Oracle 미검증 외래 키', { exact: true }).waitFor();
  await analysis.getByText('Oracle 비활성 외래 키', { exact: true }).waitFor();
  await analysis.getByRole('button', { name: '닫기', exact: true }).click();
  await dialog.getByRole('button', { name: '관계도 내보내기', exact: true }).click();
  const exportDialog = page.getByRole('dialog', { name: '관계도 내보내기', exact: true });
  await exportDialog.getByRole('status').getByText(/테이블 3개 · 관계 3개/).waitFor();
  const folder = fs.mkdtempSync(path.join(process.env.STACKPORT_TEST_ROOT || os.tmpdir(), 'oracle-erd-'));
  const file = path.join(folder, 'diagram.svg');
  try {
    await exportDialog.getByLabel('새 파일 경로', { exact: true }).fill(file);
    await exportDialog.getByRole('button', { name: '새 파일에 저장', exact: true }).click();
    await exportDialog.getByRole('status').getByText('관계도를 저장했습니다.', { exact: true }).waitFor();
    const svg = fs.readFileSync(file, 'utf8');
    assert.match(svg, /FK_ARCHIVE.*미검증/);
    assert.match(svg, /조회할 수 없는 참조 테이블/);
  } finally {
    if (fs.existsSync(file)) fs.unlinkSync(file);
    fs.rmdirSync(folder);
  }
  await exportDialog.getByRole('button', { name: '닫기', exact: true }).click();
  await tables.getByRole('button', { name: parent, exact: true }).click();
  await dialog.getByRole('button', { name: '테이블 열기', exact: true }).click();
  await workspace.getByRole('heading', { name: 'Order Header', exact: true }).waitFor();
  await workspace.getByText('REVISION', { exact: true }).waitFor();
}

async function verifyMockModelImport(page, workspace) {
  await workspace.getByRole('button', { name: '객체 탐색', exact: true }).click();
  await workspace.getByRole('button', { name: 'SP_FIXTURE', exact: true }).click();
  await workspace.getByRole('button', { name: 'Order Detail 테이블', exact: true }).click();
  await workspace.getByRole('button', { name: '관계도', exact: true }).click();
  const diagram = page.getByRole('dialog', { name: 'Oracle 관계도', exact: true });
  await diagram.getByRole('button', { name: '모델로 가져오기', exact: true }).click();
  const importDialog = page.getByRole('dialog', { name: '스키마를 모델로 가져오기', exact: true });
  await importDialog.getByLabel('모델 이름', { exact: true }).fill('Oracle 주문 모델');
  await importDialog.getByRole('status').getByText('테이블 2개 · 관계 1개', { exact: true }).waitFor();
  await importDialog.getByText('모델로 옮기지 않은 세부 옵션 1개', { exact: true }).waitFor();
  await importDialog.getByRole('button', { name: '모델 만들기', exact: true }).click();
  const model = page.getByRole('region', { name: '모델 문서 편집', exact: true });
  await model.getByRole('heading', { name: 'Oracle 주문 모델', exact: true }).waitFor();
  await model.getByRole('button', { name: 'DDL 미리보기', exact: true }).click();
  const ddl = page.getByRole('dialog', { name: '모델 DDL 미리보기', exact: true });
  await ddl.getByText('테이블 생성 2개 · 외래 키 1개', { exact: true }).waitFor();
  const sql = await ddl.getByLabel('생성 SQL 원문', { exact: true }).textContent();
  assert.match(sql, /"CODE" NUMBER\(4,0\) GENERATED ALWAYS AS IDENTITY/);
  assert.match(sql, /"LABEL" VARCHAR2\(40 CHAR\) DEFAULT q'\[O'Brien\]'/);
  assert.match(sql, /CONSTRAINT "UQ_CODE" UNIQUE \("CODE"\)/);
  assert.match(sql, /CONSTRAINT "CK_LABEL" CHECK \(LENGTH\("LABEL"\) <= 40\)/);
  assert.match(sql, /CREATE INDEX "SP_ARCHIVE"\."IX_LABEL"/);
  assert.match(sql, /CONSTRAINT "FK_CODE" FOREIGN KEY \("CODE_REF"\) REFERENCES "SP_ARCHIVE"\."Order Header" \("CODE"\)/);
  assert.match(sql, /COMMENT ON COLUMN "SP_ARCHIVE"\."Order Header"\."LABEL" IS '계정 메모'/);
  assert.doesNotMatch(sql, /CREATE SCHEMA|FK_ARCHIVE|FK_PRIVATE|ON UPDATE/);
  const folder = fs.mkdtempSync(path.join(process.env.STACKPORT_TEST_ROOT || os.tmpdir(), 'oracle-model-ddl-'));
  const file = path.join(folder, 'orders.sql');
  try {
    await ddl.getByRole('button', { name: '정의 파일 저장', exact: true }).click();
    const save = page.getByRole('dialog', { name: 'SQL 파일로 저장', exact: true });
    await save.getByLabel('새 SQL 파일 경로', { exact: true }).fill(file);
    await save.getByRole('button', { name: '새 파일에 저장', exact: true }).click();
    await ddl.getByRole('status').getByText(/SQL 파일 저장 완료/).waitFor();
    assert.equal(fs.readFileSync(file, 'utf8'), sql);
  } finally {
    if (fs.existsSync(file)) fs.unlinkSync(file);
    fs.rmdirSync(folder);
  }
  await ddl.getByRole('button', { name: '닫기', exact: true }).click();
  await model.getByRole('button', { name: '모델 비교', exact: true }).click();
  const comparison = page.getByRole('dialog', { name: '모델 비교', exact: true });
  await comparison.getByLabel('비교 기준', { exact: true }).selectOption('oracle');
  await comparison.getByLabel('기준 스키마', { exact: true }).selectOption('SP_ARCHIVE');
  await comparison.getByLabel('공통 기준 버전', { exact: true }).selectOption('1');
  await comparison.getByRole('button', { name: '비교', exact: true }).click();
  await comparison.getByRole('status').getByText(/차이 1개 · 같은 엔터티 0개 · SP_ARCHIVE/).waitFor();
  const change = comparison.getByRole('row', { name: /열 · LABEL.*DB에서 변경/ });
  await change.getByText(/DB에서 수정한 메모/).waitFor();
  await change.getByRole('checkbox', { name: /LABEL 변경 SQL에 포함/ }).check();
  await comparison.getByRole('button', { name: '변경 DDL 미리보기 (1개)', exact: true }).click();
  const changeSql = await comparison.getByLabel('변경 SQL 원문', { exact: true }).textContent();
  assert.match(changeSql, /MODIFY \("LABEL" DEFAULT q'\[O'Brien\]'\)/);
  const changePath = path.join(process.env.STACKPORT_TEST_ROOT || os.tmpdir(), `oracle-model-change-${randomUUID()}.sql`);
  await comparison.getByRole('button', { name: '정의 파일 저장', exact: true }).click();
  const exportDialog = page.getByRole('dialog', { name: 'SQL 파일로 저장', exact: true });
  await exportDialog.getByLabel('새 SQL 파일 경로', { exact: true }).fill(changePath);
  await exportDialog.getByRole('button', { name: '새 파일에 저장', exact: true }).click();
  await exportDialog.waitFor({ state: 'hidden' });
  assert.equal(fs.readFileSync(changePath, 'utf8'), changeSql);
  await comparison.getByRole('checkbox', { name: /IX_LABEL 변경 SQL에 포함/ }).check();
  await comparison.getByRole('button', { name: 'Oracle 적용 검토', exact: true }).click();
  const review = page.getByRole('dialog', { name: 'Oracle 모델 변경 적용', exact: true });
  await review.getByText(/DDL 3문/).waitFor();
  await review.getByRole('button', { name: '사전 백업', exact: true }).click();
  const backup = page.getByRole('dialog', { name: 'Oracle Data Pump', exact: true });
  await backup.getByRole('button', { name: '스키마 백업', exact: true }).waitFor();
  assert.equal(await backup.getByRole('button', { name: '덤프 가져오기', exact: true }).count(), 0);
  await backup.getByLabel('닫기', { exact: true }).click();
  const apply = review.getByRole('button', { name: '선택한 변경 적용', exact: true });
  assert.equal(await apply.isDisabled(), true);
  await review.getByRole('checkbox', { name: '대상 스키마와 적용할 SQL을 검토했습니다.', exact: true }).check();
  assert.equal(await apply.isDisabled(), true);
  await review.getByLabel('운영 환경 확인', { exact: true }).fill('PROD');
  await apply.click();
  await review.waitFor({ state: 'hidden' });
  const applied = comparison.getByRole('region', { name: 'Oracle 변경 적용 결과', exact: true });
  await applied.getByRole('status').getByText('확정 및 확인 1문 · 실행 거부 1문 · 실행하지 않음 1문', { exact: true }).waitFor();
  await applied.getByText(/인덱스 삭제.*ORA-00054/).waitFor();
  await change.getByText(/q'\[O'Brien\]'.*DB에서 수정한 메모/).waitFor();
  assert.equal(await change.getByRole('checkbox', { name: /LABEL 변경 SQL에 포함/ }).count(), 0);
  await comparison.getByRole('button', { name: '모델 병합', exact: true }).click();
  await change.getByRole('checkbox').check();
  await comparison.getByRole('button', { name: '병합 미리보기', exact: true }).click();
  await comparison.getByRole('button', { name: '초안에 반영', exact: true }).click();
  await comparison.waitFor({ state: 'hidden' });
  const saved = await page.evaluate(async () => {
    const invoke = window.__TAURI_INTERNALS__.invoke;
    const project = (await invoke('list_projects')).find(item => item.name === 'Oracle 바인드 입력 검증');
    const model = (await invoke('list_schema_models', { projectId: project.id })).find(item => item.name === 'Oracle 주문 모델');
    return invoke('open_schema_model', { projectId: project.id, id: model.id });
  });
  const comment = document => document.entities.find(entity => entity.name === 'Order Header').columns.find(column => column.name === 'LABEL').comment;
  assert.equal(saved.revision, 1);
  assert.equal(comment(saved.document), '계정 메모');
  assert.equal(comment(saved.draft.document), 'DB에서 수정한 메모');
}

async function verifyOracleRelations(command, id, child, parent, hiddenObject) {
  const count = (filters, object = child) => command('oracle_record_count', {
    id, object, request: randomUUID(), clauses: { conjunction: 'all', filters, sort: [sort('TENANT_REF', 'desc')] },
  });
  assert.equal(await count([]), '52');
  assert.equal(await count([comparison('REVISION_REF', 'eq', '41')]), '51');
  await assert.rejects(count([], hiddenObject));
  const links = object => command('oracle_relations', { id, object });
  const related = (object, relation, page = 0, key = ['7', '41']) => command('oracle_related_page', {
    id, object, request: randomUUID(), input: { relation, page, values: key.map(value => ({ kind: 'text', value })) },
  });
  const parents = await links(child);
  assert.equal(parents.length, 2);
  assert.ok(parents.every(link => link.object === parent && link.direction === 'parent' && link.schema === reader));
  const forward = parents.find(link => link.columns.length === 2);
  assert.deepEqual(forward.columns, ['TENANT_REF', 'REVISION_REF']);
  assert.deepEqual(forward.target_columns, ['TENANT', 'REVISION']);
  const preview = await related(child, forward);
  assert.deepEqual(preview.rows.map(row => row[preview.columns.indexOf('LABEL')].display), ['linked row']);
  assert.equal(preview.has_next, false);
  assert.deepEqual((await related(child, forward, 0, ['8', '41'])).rows, []);
  const reverse = (await links(parent)).find(link => link.id === forward.id);
  assert.equal(reverse.direction, 'child');
  assert.equal(reverse.object, child);
  assert.deepEqual(reverse.columns, forward.target_columns);
  assert.deepEqual(reverse.target_columns, forward.columns);
  const first = await related(parent, reverse);
  assert.equal(first.rows.length, 50);
  assert.equal(first.has_next, true);
  assert.equal(first.more_columns, true);
  assert.ok(!first.columns.includes('SECRET_REF'));
  const last = await related(parent, reverse, 1);
  assert.equal(last.rows.length, 1);
  assert.equal(last.has_next, false);
  assert.equal(last.rows[0][last.columns.indexOf('REVISION_REF')].display, '41');
  assert.deepEqual(await links(hiddenObject), []);
  await assert.rejects(related(child, { ...forward, object: hiddenObject }), /관계 목록/);
  await assert.rejects(related(child, { ...forward, target_columns: ['REVISION', 'TENANT'] }), /관계 목록/);
}

async function verifyOracleModelDefault(command, id, projectId, firstBaseline) {
  const schema = reader;
  const tableName = 'Diagram Parent';
  const scope = { id, projectId, schema };
  const labelColumn = baseline => baseline.tables.find(table => table.source.schema === schema && table.source.name === tableName)
    .columns.find(column => column.name === 'LABEL');
  const apply = async (baseline, value) => {
    const original = labelColumn(baseline);
    const field = { id: randomUUID(), name: 'LABEL', data_type: original.declared_type, required: original.not_null,
      primary_key: false, default_sql: value };
    const entity = { id: randomUUID(), schema, name: tableName, columns: [field] };
    const review = await command('review_oracle_model_changes', { ...scope, fingerprint: baseline.fingerprint,
      document: { format: 2, name: 'Oracle 동기화 픽스처', kind: 'physical', engine: 'oracle', entities: [entity], relationships: [] },
      changes: [{ operation: 'change_default', entity: entity.id, column: field.id }] });
    assert.equal(review.statements, 1);
    const request = { id, token: review.token, confirmed: true, production: 'PROD' };
    assert.equal(review.requires_production_confirmation, true);
    await assert.rejects(command('apply_oracle_model_sync', { ...request, production: '' }), /PROD/);
    const report = await command('apply_oracle_model_sync', request);
    assert.deepEqual(report.statements.map(step => step.status), ['applied'], JSON.stringify(report));
    await assert.rejects(command('apply_oracle_model_sync', request), /만료|사용/);
    const after = await command('oracle_model_baseline', scope);
    assert.equal(labelColumn(after).default_sql, value);
    return after;
  };
  const before = labelColumn(firstBaseline).default_sql;
  const changed = await apply(firstBaseline, "'model-reviewed'");
  await apply(changed, before);
}

async function verifyOracleBindings(command, id) {
  const source = (sql, cursor_byte = null) => ({ sql, first_line: 1, cursor_byte });
  const inspect = input => command('oracle_query_parameters', { id, input });
  const run = (sql, parameters, requestId = randomUUID()) =>
    command('run_oracle_query', { id, requestId, input: { ...source(sql), parameters, confirmation: 'PROD' } });
  const example = `SELECT q'[한글 :ignored]', :p, :P FROM dual; -- :comment
SELECT :"Mixed name", :3 FROM dual;`;
  assert.deepEqual(await inspect(source(example)), ['P', 'Mixed name', '3']);
  assert.deepEqual(await inspect(source(example, Buffer.byteLength(example.split('\n')[0] + '\n'))), ['Mixed name', '3']);

  const exact = '-12345678901234567890123456789012.345678';
  const result = await run(`BEGIN
  INSERT INTO ${executionFixture} VALUES (:id);
END;
/
SELECT id, :d amount, :r bytes, :M missing, :"Mixed name" caption, :3 measured
FROM ${executionFixture} WHERE id = :ID + :id - :id;`, [
    { name: 'Mixed name', kind: 'text', value: "짜'🚀" }, { name: 'D', kind: 'decimal', value: exact },
    { name: 'R', kind: 'blob', value: '00ff11' }, { name: 'M', kind: 'null' },
    { name: '3', kind: 'real', value: '1.5' }, { name: 'ID', kind: 'integer', value: '23' },
  ]);
  assert.equal(result.status, 'succeeded', JSON.stringify(result.error));
  assert.equal(result.transaction, 'rolled_back');
  assert.deepEqual(result.statements[1].data.rows[0].map(cell => cell?.text ?? null),
    ['23', exact, '00FF11', null, "짜'🚀", '1.5']);

  const mismatch = await run(`INSERT INTO ${executionFixture} VALUES (24); COMMIT; SELECT :missing FROM dual;`, []);
  assert.equal(mismatch.status, 'failed');
  assert.equal(mismatch.statements.length, 0);
  const checked = await oracleQuery(command, id, `SELECT id FROM ${executionFixture} WHERE id IN (23, 24)`);
  assert.equal(checked.statements[0].data.rows_received, 0);

  const masked = 'stackport-oracle-bind-secret';
  const requestId = randomUUID();
  const failed = await run('BEGIN RAISE_APPLICATION_ERROR(-20035, :value); END;\n/',
    [{ name: 'VALUE', kind: 'text', value: masked, masked: true }], requestId);
  assert.equal(failed.status, 'failed');
  assert.equal(failed.error.code, 20035);
  assert.match(failed.error.message, /숨긴 값/);
  assert.doesNotMatch(JSON.stringify(failed), new RegExp(masked));
  const event = (await command('list_audit_events', {})).events.find(item => item.correlation_id === requestId);
  assert.equal(event.outcome, 'failed');
  assert.doesNotMatch(JSON.stringify(event), new RegExp(masked));
}

async function verifyExports(command, id, profile, folder, catalog, hiddenObject) {
  const objectId = name => catalog.find(item => item.name === name)?.id;
  const read = name => JSON.parse(fs.readFileSync(path.join(folder, name), 'utf8'));
  const emptyClauses = { filters: [], conjunction: 'all', sort: [] };
  const save = (object, name, { format = 'json', clauses = emptyClauses, requestId = randomUUID() } = {}) =>
    command('export_oracle', { id, object, requestId, clauses, options: {
      destination: path.join(folder, name), format, include_header: true, spreadsheet_safe: true,
    } });
  const wide = objectId('Export Fixture');
  const requestId = randomUUID();
  const clauses = { filters: [comparison('ID', 'ge', '2')], conjunction: 'all', sort: [sort('ID', 'desc')] };
  const result = await save(wide, 'wide.json', { clauses, requestId });
  assert.equal(result.status, 'exported');
  assert.equal(result.report.rows, 120);
  assert.equal(result.report.size_bytes, fs.statSync(path.join(folder, 'wide.json')).size);
  const full = read('wide.json');
  assert.equal(full.format, 'stackport.oracle-results');
  assert.equal(full.version, 1);
  assert.equal(full.columns.length, 75);
  assert.deepEqual(full.columns[2], { name: 'AMOUNT', data_type: 'NUMBER(38,6)' });
  assert.equal(full.columns[4].encoding, 'hex');
  assert.equal(full.columns.at(-1).name, 'EXTRA_66');
  assert.deepEqual(full.rows.map(row => row[0]), Array.from({ length: 120 }, (_, i) => String(121 - i)));
  const first = full.rows[0];
  assert.equal(first[1], 'a'.repeat(21844) + '🚀' + '한'.repeat(20000) + '\n끝');
  assert.equal(first[2], '-12345678901234567890123456789012.345678');
  assert.equal(first[4], Buffer.from(Array.from({ length: 256 }, (_, i) => i)).toString('hex').toUpperCase().repeat(280));
  assert.match(first[5], /^2026-09-18T04:12:33\.123456789\+09:00\[Asia\/Seoul\]$/i);
  assert.equal(first[6], '2026-09-17T19:12:33.123456789Z');
  assert.equal(first[7], 'P2DT3H4M5.123456789S');
  assert.equal(first[8], '국'.repeat(23000) + '🚀終');
  assert.equal(first.at(-1), '242');
  assert.equal(full.rows.at(-2)[1], null);
  assert.equal(full.rows.at(-1)[1], '');
  assert.equal(full.rows.at(-1)[4], '');
  const event = (await command('list_audit_events', {})).events.find(item => item.correlation_id === requestId);
  assert.deepEqual([event.operation, event.profile_id, event.environment, event.object_name, event.affected_count],
    ['oracle.export.json', profile.id, 'PROD', `"${owner}"."Export Fixture"`, 120]);

  const csv = await save(wide, 'safe.csv', { format: 'csv', clauses: {
    filters: [comparison('ID', 'le', '3')], conjunction: 'all', sort: [],
  } });
  assert.equal(csv.report.rows, 3);
  assert.equal(csv.report.protected_fields, 1);
  const csvPath = path.join(folder, 'safe.csv');
  const csvText = fs.readFileSync(csvPath, 'utf8');
  assert.match(csvText, /1,"'=SUM\(1,2\)",-12345678901234567890123456789012\.345678,"X'00FF11'",\\N,/);
  assert.match(csvText, /2,"",-12345678901234567890123456789012\.345678,\\N,"X''",/);
  assert.match(csvText, /3,\\N,-12345678901234567890123456789012\.345678,\\N,\\N,/);
  await assert.rejects(save(wide, 'safe.csv', { format: 'csv' }), /같은 이름의 파일이 이미 있습니다/);
  assert.equal(fs.readFileSync(csvPath, 'utf8'), csvText);
  assert.equal((await save(objectId('Recent View'), 'view.json')).report.rows, 2);
  assert.equal((await save(objectId('Daily Summary'), 'materialized.json')).report.rows, 1);
  assert.deepEqual(read('materialized.json').rows, [['1', '61']]);
  const native = objectId('Native Scalars');
  if (native !== undefined) {
    await save(native, 'native.json');
    const [row] = read('native.json').rows;
    assert.deepEqual(row.slice(0, 2), ['true', '1.25']);
    assert.match(row[2], /12345678901234567890123456789012345678/);
    assert.deepEqual(JSON.parse(row[2]).a, [null, true]);
    assert.equal(JSON.parse(row[2]).s, '한글');
    assert.deepEqual(row.slice(3), ['null', null]);
  }
  for (const [object, name, error] of [
    [hiddenObject, 'hidden.json', /공개되지/],
    [objectId('Oversize Export'), 'oversize.json', /32 MiB/],
    [objectId('Unsupported Export'), 'unsupported.json', /BFILE/],
  ]) {
    await assert.rejects(save(object, name), error);
    assert.equal(fs.existsSync(path.join(folder, name)), false);
  }

  const cancelled = randomUUID();
  const progress = () => command('oracle_export_progress', { id, requestId: cancelled });
  const cancel = requestId => command('cancel_oracle_export', { id, requestId });
  const stopped = save(objectId('Late Export'), 'cancelled.json', { requestId: cancelled,
    clauses: { ...emptyClauses, sort: [sort('ID', 'asc')] } });
  const settled = stopped.then(value => ({ value }), error => ({ error: String(error) }));
  try {
    const until = Date.now() + 10_000;
    while (!(await progress() > 0) && Date.now() < until) {
      const exited = await Promise.race([settled, new Promise(resolve => setTimeout(resolve, 40))]);
      if (exited) assert.fail(`Export finished before it could be interrupted: ${JSON.stringify(exited)}`);
    }
    assert.ok(await progress() > 0);
    await assert.rejects(save(wide, 'concurrent.json'), /이미 실행 중/);
    assert.ok((await command('oracle_schemas', { id, search: owner, page: 0 })).items.includes(owner));
    assert.equal(await cancel(randomUUID()), false);
    assert.equal(await cancel(cancelled), true);
    assert.deepEqual(await stopped, { status: 'cancelled' });
    assert.equal(await progress(), null);
  } finally { await cancel(cancelled).catch(() => {}); }
  assert.equal(fs.existsSync(path.join(folder, 'cancelled.json')), false);
  assert.ok(fs.readdirSync(folder).every(file => !file.startsWith('.stackport-')));
  assert.equal((await save(wide, 'after-cancel.json')).report.rows, 121);
}

async function verifyPumpSchedule(page, workspace, call, profile, secret, directory, serverPath) {
  const credential = { profileId: profile.id, revision: profile.revision };
  const target = { profileId: profile.id, profileRevision: profile.revision, confirmation: 'PROD' };
  const readPlan = () => call('oracle_backup_plan', { profileId: profile.id });
  const inspect = confirmation => call('oracle_backup_source', { ...target, confirmation, directory });
  await assert.rejects(inspect(''), /PROD/);
  await assert.rejects(inspect('PROD'), /저장한 암호/);
  const saved = await call('open_oracle', { ...credential, password: secret, rememberPassword: true, confirmation: 'PROD' });
  assert.equal(saved.credential_warning, null);
  await call('close_oracle', { id: saved.id });
  try {
    const checked = await inspect('PROD');
    assert.equal(checked.scope.name, directory);
    assert.equal(checked.scope.path, serverPath);
    assert.ok(checked.estimated_bytes > 0);
    const input = { directory, prefix: 'fixture', retention_days: 7, next_at: null };
    await assert.rejects(call('save_oracle_backup_plan', { ...target, input, reviewed: { ...checked.scope, path: '/unreviewed' } }), /변경/);

    await workspace.getByRole('button', { name: '백업 계획', exact: true }).click();
    const form = page.getByRole('dialog', { name: 'Oracle 백업 계획', exact: true });
    await form.getByLabel('Oracle 디렉터리 이름').fill(directory);
    await form.getByLabel('운영 백업 확인').fill('PROD');
    const save = form.getByRole('button', { name: '계획 저장', exact: true });
    assert.equal(await save.isDisabled(), true);
    await form.getByRole('button', { name: '계획 검증', exact: true }).click();
    const validation = form.getByRole('region', { name: '백업 계획 검증 결과' });
    await validation.getByText(/내보내기와 체크섬 검증 권한/).waitFor();
    await validation.getByText(`${directory} · ${serverPath}`, { exact: true }).waitFor();
    assert.equal((await readPlan()).plan, null);
    const first = await page.evaluate(() => {
      const time = new Date(Date.now() + 9000);
      return new Date(time.getTime() - time.getTimezoneOffset() * 60_000).toISOString().slice(0, 19);
    });
    await form.getByLabel('첫 실행 (이 장치 시각)', { exact: true }).fill(first);
    await save.click();
    await form.getByText('백업 계획을 저장했습니다.', { exact: true }).waitFor();
    const completed = form.getByText(/^무결성 검사 통과 · 예약 실행/);
    const settled = form.getByText(/^(무결성 검사 통과|실패|완료 확인 필요|취소됨|시간 초과|건너뜀) · 예약 실행/);
    await settled.first().waitFor({ timeout: 240_000 });
    assert.ok(await completed.isVisible(), await form.innerText());
    await completed.click();
    const snapshot = await readPlan();
    assert.deepEqual(snapshot.plan.oracle_scope, checked.scope);
    const [run] = snapshot.runs;
    assert.equal(run.engine, 'Oracle');
    assert.equal(run.trigger_kind, 'scheduled');
    assert.equal(run.scheduled_at, Date.parse(first) / 1000);
    assert.equal(run.artifact, null);
    assert.ok(run.size_bytes > 0);
    assert.match(run.path, /oracle-backup-.*\.dmp$/);
    await form.getByText(run.server_artifact.set_id, { exact: true }).waitFor();
    await form.getByText(/서버 SHA-256 검증/).waitFor();
    await form.getByRole('button', { name: '예약 중지', exact: true }).click();
    await form.getByText('예약 실행을 중지했습니다.', { exact: true }).waitFor();
    const paused = (await readPlan()).plan;
    assert.equal(paused.next_at, null);
    const manual = await call('run_oracle_backup_plan', { ...target, revision: paused.revision });
    assert.equal(manual.status, 'succeeded', manual.message);
    assert.notEqual(manual.server_artifact.set_id, run.server_artifact.set_id);
    await form.getByRole('button', { name: '닫기', exact: true }).click();
    const history = await call('list_backup_history', { filter: { project_id: profile.project_id, trigger_kind: 'scheduled' }, before: null });
    assert.equal(history.entries[0].server_artifact.set_id, run.server_artifact.set_id);
    await call('forget_oracle_password', credential);
    const unavailable = await call('run_oracle_backup_plan', { ...target, revision: paused.revision });
    assert.equal(unavailable.status, 'failed');
    assert.match(unavailable.message, /저장한 암호/);
    return run;
  } finally {
    await call('forget_oracle_password', credential).catch(() => {});
  }
}

async function verifyPump(page, python) {
  page.setDefaultTimeout(20_000);
  const call = (name, args) => page.evaluate(({ name, args }) => window.__TAURI_INTERNALS__.invoke(name, args), { name, args });
  const fixture = (...args) => execFileSync(python, [
    path.join(__dirname, 'oracle-pump-fixture.py'), String(port), run, service, ...args,
  ], { encoding: 'utf8', windowsHide: true, timeout: 120_000 });
  fixture('setup');
  const source = 'SP_PUMP_' + run;
  const directory = 'SP_DUMP_' + run;
  const readonly = 'SP_DUMP_READ_' + run;
  const writeonly = 'SP_DUMP_WRITE_' + run;
  const secret = 'StackPortPump89Qa';
  const project = await call('create_project', { name: 'Oracle Data Pump 실서버 검증' });
  await page.reload();
  await page.getByLabel('프로젝트', { exact: true }).selectOption(project.id);
  await chooseDatabase(page, engine);
  const form = page.getByRole('dialog', { name: engine + ' 연결 추가', exact: true });
  await form.getByLabel('연결 이름').fill('Data Pump 검증');
  await form.getByLabel('호스트 이름 또는 IP').fill('localhost');
  await form.getByLabel('서비스 이름', { exact: true }).fill(service);
  await form.getByLabel('사용자 이름').fill(source);
  await form.getByLabel('환경').selectOption('PROD');
  await form.getByLabel('전송 방식').selectOption(tcpOnly ? 'tcp' : 'tcps');
  await form.getByLabel('포트').fill(String(tcpOnly ? port : tcpsPort));
  if (!tcpOnly) await form.getByLabel('CA 인증서 경로 (선택)').fill(ca);
  await form.getByRole('button', { name: '저장', exact: true }).click();
  await form.waitFor({ state: 'detached' });
  const [profile] = await call('list_oracle_profiles', { projectId: project.id });
  const limited = await call('create_oracle_profile', {
    projectId: project.id, input: { ...profile.settings, name: 'Data Pump 제한 계정', username: 'SP_READ_' + run },
  });
  const open = profile => call('open_oracle', { profileId: profile.id, revision: profile.revision, password: secret, confirmation: 'PROD' });
  const inspect = (id, filename, name = directory, expectedJob = null) => call('inspect_oracle_pump_dump', { id, directory: name, filename, expectedJob });
  const preview = (id, content, name = directory, verify_checksum = false) => call('preview_oracle_pump_export', {
    id, options: { directory: name, content, verify_checksum },
  });
  const apply = (id, token, changes = {}) => call('run_oracle_pump_export', {
    id, requestId: randomUUID(), token, approved: true, confirmation: 'PROD', ...changes,
  });
  const dumps = {};
  let checksumSupported = false;
  const { id: readerId } = await open(limited);
  try {
    const caps = await call('oracle_pump_capabilities', { id: readerId });
    assert.equal(caps.create_table, false);
    assert.ok(caps.directories.some(item => item.name === readonly && item.readable && !item.writable));
    await assert.rejects(preview(readerId, 'all'), /CREATE TABLE/);
  } finally { await call('close_oracle', { id: readerId }); }

  const { id } = await open(profile);
  try {
    const caps = await call('oracle_pump_capabilities', { id });
    assert.equal(caps.schema, source);
    assert.equal(caps.create_table, true);
    checksumSupported = caps.checksum_supported;
    if (process.env.STACKPORT_ORACLE_TEST_CHECKSUM === '1') assert.equal(checksumSupported, true);
    assert.ok(caps.directories.some(item => item.name === directory && item.readable && item.writable));
    await assert.rejects(preview(id, 'all', readonly), /WRITE/);
    await assert.rejects(preview(id, 'all', writeonly, true), /READ/);
    await assert.rejects(inspect(id, '../archive.dmp'), /파일 이름/);
    const conflict = await preview(id, 'all');
    assert.equal(conflict.schema, source);
    assert.match(conflict.filename, /^stackport-[a-f0-9]{32}\.dmp$/);
    fixture('protect', conflict.filename);
    await assert.rejects(apply(id, conflict.token, { approved: false }), /서버 파일 경로/);
    await assert.rejects(apply(id, conflict.token, { confirmation: '' }), /PROD/);
    const preserved = await apply(id, conflict.token);
    assert.equal(preserved.status, 'failed', JSON.stringify(preserved));
    fixture('check-protected', conflict.filename);
    await assert.rejects(apply(id, conflict.token), /미리보기/);
    const cancelledPlan = await preview(id, 'all');
    const requestId = randomUUID();
    const running = apply(id, cancelledPlan.token, { requestId });
    void running.catch(() => {});
    let started = false;
    for (let attempt = 0; attempt < 160; attempt++) {
      const progress = await call('oracle_pump_progress', { id, requestId });
      if (progress?.started) { started = true; break; }
      await new Promise(resolve => setTimeout(resolve, 150));
    }
    assert.ok(started, 'Oracle did not report that the cancellable job had started.');
    assert.equal(await call('cancel_oracle_pump', { id, requestId }), true);
    const cancelled = await running;
    assert.equal(cancelled.status, 'cancelled', JSON.stringify(cancelled));
    for (const content of ['metadata', 'data']) {
      const plan = await preview(id, content);
      const run = await apply(id, plan.token);
      assert.equal(run.status, 'succeeded', JSON.stringify(run));
      dumps[content] = run.filename;
    }
  } finally { await call('close_oracle', { id }); }

  const explorer = page.getByRole('complementary', { name: '작업 공간 탐색기', exact: true });
  await explorer.getByRole('button', { name: engine + ' Data Pump 검증 열기', exact: true }).click();
  const workspace = page.getByRole('region', { name: engine + ' 작업 공간', exact: true });
  await workspace.getByRole('button', { name: engine + ' 연결', exact: true }).click();
  const login = page.getByRole('dialog', { name: engine + ' 연결', exact: true });
  await login.getByLabel(engine + ' 암호').fill(secret);
  await login.getByLabel('운영 환경 확인').fill('PROD');
  await login.getByRole('button', { name: '연결', exact: true }).click();
  await login.waitFor({ state: 'detached' });
  await workspace.getByRole('button', { name: 'Data Pump', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Oracle Data Pump', exact: true });
  await dialog.getByLabel('Oracle 디렉터리').selectOption(directory);
  if (checksumSupported) await dialog.getByRole('checkbox', { name: '저장 후 SHA-256 검증', exact: true }).check();
  await dialog.getByRole('button', { name: '백업 미리보기', exact: true }).click();
  const start = dialog.getByRole('button', { name: '백업 실행', exact: true });
  await start.waitFor();
  assert.ok(await start.isDisabled());
  const file = await dialog.getByText(/^stackport-[a-f0-9]{32}\.dmp$/, { exact: true }).textContent();
  await dialog.getByRole('checkbox', { name: '스키마와 서버 파일 경로를 확인했습니다.' }).check();
  assert.ok(await start.isDisabled());
  await dialog.getByLabel('운영 확인 문구 PROD').fill('PROD');
  await start.click();
  const success = dialog.getByRole('status').filter({ hasText: 'Oracle 서버에 덤프를 저장했습니다.' });
  await success.or(dialog.getByRole('alert')).first().waitFor({ timeout: 180_000 });
  assert.ok(await success.isVisible(), await dialog.innerText());
  let verifiedGuid;
  if (checksumSupported) {
    assert.match(await success.textContent(), /SHA-256 검증을 통과/);
    verifiedGuid = await dialog.getByText('검증한 덤프 세트 ID', { exact: true }).locator('xpath=following-sibling::dd[1]').textContent();
  }
  await dialog.getByRole('button', { name: '이 덤프의 헤더 확인' }).click();
  assert.equal(await dialog.getByLabel('덤프 파일 이름').inputValue(), file);
  await dialog.getByRole('button', { name: '헤더 읽기', exact: true }).click();
  const inspected = dialog.getByRole('status').filter({ hasText: '덤프 헤더를 확인했습니다.' });
  await inspected.or(dialog.getByRole('alert')).first().waitFor({ timeout: 25_000 });
  assert.ok(await inspected.isVisible(), await dialog.innerText());
  await dialog.getByText('덤프 세트 ID', { exact: true }).waitFor();
  const { id: verifier } = await open(profile);
  try {
    const header = await inspect(verifier, file, readonly);
    if (checksumSupported) assert.equal(verifiedGuid, header.guid);
    assert.match(header.guid, /^[a-f0-9-]{32,36}$/i);
    assert.equal(header.job, `"${source}"."SP_EXP_${file.slice(10, 32).toUpperCase()}"`);
    assert.match(header.source_version, /^\d+(?:\.\d+)*/);
    assert.ok(BigInt(header.size_bytes) > 0);
    await assert.rejects(inspect(verifier, file, readonly, 'SP_DIFFERENT_JOB'), /일치하지/);
  } finally { await call('close_oracle', { id: verifier }); }

  await dialog.getByRole('button', { name: '닫기', exact: true }).last().click();
  dumps.all = file;
  let scheduled;
  if (checksumSupported) {
    scheduled = await verifyPumpSchedule(page, workspace, call, profile, secret, directory, process.env.STACKPORT_ORACLE_PUMP_DIRECTORY_PATH);
    dumps.all = path.basename(scheduled.path);
    const { id: scheduleVerifier } = await open(profile);
    try {
      const header = await inspect(scheduleVerifier, dumps.all, readonly, scheduled.server_artifact.set_name);
      assert.equal(header.guid.replaceAll('-', '').toLowerCase(), scheduled.server_artifact.set_id.replaceAll('-', ''));
      assert.equal(Number(header.size_bytes), scheduled.size_bytes);
    } finally { await call('close_oracle', { id: scheduleVerifier }); }
  }

  const restores = {};
  for (const kind of ['metadata', 'data', 'all']) {
    restores[kind] = await call('create_oracle_profile', {
      projectId: project.id, input: {
        ...profile.settings, name: 'Data Pump 가져오기 ' + kind, username: 'SP_' + kind.toUpperCase() + '_' + run,
      },
    });
  }
  const reviewImport = (id, content, changes = {}) => call('preview_oracle_pump_import', {
    id, options: { directory, filename: dumps[content], source, content, ...changes },
  });
  const runImport = (id, plan, changes = {}) => call('run_oracle_pump_import', {
    id, requestId: randomUUID(), token: plan.token, target: plan.target, approved: true, confirmation: 'PROD', ...changes,
  });
  const { id: importId } = await open(restores.metadata);
  try {
    const caps = await call('oracle_pump_capabilities', { id: importId });
    assert.ok(caps.directories.some(item => item.name === directory && item.readable && !item.writable));
    await assert.rejects(reviewImport(importId, 'metadata', { filename: '../escape.dmp' }), /파일 이름/);
    const staleTarget = await reviewImport(importId, 'metadata');
    assert.equal(staleTarget.target, 'SP_METADATA_' + run);
    assert.equal(staleTarget.source, source);
    assert.equal(staleTarget.tablespace, 'SP_PUMP_DEST_' + run);
    assert.match(staleTarget.target_version, /^\d+[.]/);
    await assert.rejects(runImport(importId, staleTarget, { target: 'WRONG' }), /대상 스키마 이름/);
    await assert.rejects(runImport(importId, staleTarget, { approved: false }), /적용 방식/);
    await assert.rejects(runImport(importId, staleTarget, { confirmation: '' }), /PROD/);
    fixture('change-schema', 'metadata');
    try {
      await assert.rejects(runImport(importId, staleTarget), /기존 객체/);
      await assert.rejects(reviewImport(importId, 'metadata'), /기존 객체/);
    } finally { fixture('reset-schema', 'metadata'); }
    await assert.rejects(runImport(importId, staleTarget), /미리보기/);
    const staleDump = await reviewImport(importId, 'metadata');
    fixture('swap', dumps.metadata, dumps.data);
    try {
      await assert.rejects(runImport(importId, staleDump), /덤프 또는 대상 스키마가 변경/);
      fixture('check-empty', 'metadata');
    } finally { fixture('swap-back', dumps.metadata, dumps.data); }
    const reported = await runImport(importId, await reviewImport(importId, 'metadata'));
    assert.equal(reported.status, 'succeeded', JSON.stringify(reported));
    assert.equal(reported.verification.tables, 1);
    fixture('check-import', 'metadata');
  } finally { await call('close_oracle', { id: importId }); }

  const { id: dataId } = await open(restores.data);
  try {
    await assert.rejects(reviewImport(dataId, 'data'), /호환되는 테이블 구조/);
    fixture('prepare-data');
    const plan = await reviewImport(dataId, 'data');
    assert.deepEqual(plan.tables, ['KEPT', 'PROOF']);
    const reported = await runImport(dataId, plan);
    assert.equal(reported.status, 'succeeded', JSON.stringify(reported));
    assert.equal(reported.verification.tables, 2);
    fixture('check-import', 'data');
  } finally { await call('close_oracle', { id: dataId }); }

  await workspace.getByRole('button', { name: engine + ' 연결 끊기', exact: true }).click();
  await page.reload();
  await page.getByLabel('프로젝트', { exact: true }).selectOption(project.id);
  await explorer.getByRole('button', { name: engine + ' Data Pump 가져오기 all 열기', exact: true }).click();
  await workspace.getByRole('button', { name: engine + ' 연결', exact: true }).click();
  await login.getByLabel(engine + ' 암호').fill(secret);
  await login.getByLabel('운영 환경 확인').fill('PROD');
  await login.getByRole('button', { name: '연결', exact: true }).click();
  await login.waitFor({ state: 'detached' });
  await workspace.getByRole('button', { name: 'Data Pump', exact: true }).click();
  await dialog.getByRole('button', { name: '덤프 가져오기', exact: true }).click();
  await dialog.getByLabel('Oracle 디렉터리').selectOption(directory);
  await dialog.getByLabel('덤프 파일 이름').fill(dumps.all);
  await dialog.getByLabel('원본 스키마 이름').fill(source);
  await dialog.getByRole('button', { name: '가져오기 미리보기', exact: true }).click();
  const applyRestore = dialog.getByRole('button', { name: '가져오기 실행', exact: true });
  await applyRestore.waitFor();
  await dialog.getByText('SP_PUMP_DEST_' + run, { exact: true }).waitFor();
  assert.equal(await applyRestore.isDisabled(), true);
  await dialog.getByRole('checkbox', { name: '원본 덤프와 대상 스키마, 적용 방식을 확인했습니다.' }).check();
  await dialog.getByLabel('대상 스키마 이름 확인').fill('SP_ALL_' + run);
  assert.equal(await applyRestore.isDisabled(), true);
  await dialog.getByLabel('운영 확인 문구 PROD').fill('PROD');
  await applyRestore.click();
  const imported = dialog.getByRole('status').filter({ hasText: '대상 스키마에 가져왔습니다.' });
  await imported.or(dialog.getByRole('alert')).first().waitFor({ timeout: 180_000 });
  assert.ok(await imported.isVisible(), await dialog.innerText());
  await dialog.getByText('대상 객체', { exact: true }).waitFor();
  fixture('check-import', 'all');

  const { events } = await call('list_audit_events', { before: null });
  const audit = events.filter(event => event.operation.startsWith('oracle.pump.export'));
  assert.ok(audit.some(event => event.outcome === 'succeeded'));
  assert.ok(audit.some(event => event.outcome === 'failed'));
  assert.doesNotMatch(JSON.stringify(audit), /\.dmp|SP_PUMP_|SP_DUMP_|StackPortPump89Qa/);
  const schedules = events.filter(event => event.operation === 'oracle.backup.schedule');
  if (scheduled) assert.ok(schedules.some(event => event.correlation_id === scheduled.id && event.outcome === 'succeeded'));
  assert.doesNotMatch(JSON.stringify(schedules), /\.dmp|SP_PUMP_|SP_DUMP_|StackPortPump89Qa/);
  const imports = events.filter(event => event.operation === 'oracle.pump.import');
  assert.equal(imports.filter(event => event.outcome === 'succeeded').length, 3);
  assert.doesNotMatch(JSON.stringify(imports), /\.dmp|SP_METADATA_|SP_DATA_|SP_ALL_|StackPortPump89Qa/);
}

async function main() {
  const cdp = process.env.STACKPORT_CDP_URL || 'http://127.0.0.1:9369';
  if (process.env.STACKPORT_ORACLE_TEST_MOCK_BIND_EDITOR === '1') {
    const browser = await chromium.connectOverCDP(cdp);
    try { await verifyMockBindEditor(browser.contexts()[0].pages()[0]); }
    finally { await browser.close(); }
    console.log('Oracle model comparison, SQL export, production confirmation, partial application and refresh passed in Windows with mocked Oracle server metadata.');
    return;
  }
  assert.ok(Number.isInteger(port) && port >= 1024 && port <= 65535);
  if (!tcpOnly) {
    assert.ok(Number.isInteger(tcpsPort) && tcpsPort >= 1024 && tcpsPort <= 65535 && port !== tcpsPort);
    assert.ok(ca && path.isAbsolute(ca));
  }
  assert.ok(process.env.STACKPORT_ORACLE_SYS_PASSWORD);
  const python = process.env.STACKPORT_TEST_PYTHON || 'python';
  if (process.env.STACKPORT_ORACLE_PUMP_DIRECTORY_PATH) {
    const browser = await chromium.connectOverCDP(cdp);
    try { await verifyPump(browser.contexts()[0].pages()[0], python); }
    finally { await browser.close(); }
    console.log('Oracle Windows Data Pump E2E passed (directory permissions, export and import in three modes, dump identity and target conflicts, append preservation, and isolated value checks).');
    return;
  }
  const object = Number(execFileSync(python, [path.join(__dirname, 'oracle-fixture.py'), String(port), run, service], {
    encoding: 'utf8', windowsHide: true, timeout: 90_000,
  }).trim());
  assert.ok(Number.isSafeInteger(object) && object > 0);
  const browser = await chromium.connectOverCDP(cdp);
  const exportFolder = fs.mkdtempSync(path.join(process.env.STACKPORT_TEST_ROOT || os.tmpdir(), 'stackport-oracle-export-'));
  try { await verify(browser.contexts()[0].pages()[0], object, exportFolder); }
  finally {
    await browser.close();
    for (const file of fs.readdirSync(exportFolder)) fs.unlinkSync(path.join(exportFolder, file));
    fs.rmdirSync(exportFolder);
  }
  console.log(`Oracle Windows E2E passed (${tcpOnly ? 'native TCP' : 'native TCP and TCPS'}, scoped object search, object definitions, permissions, native values, filters, sorting, saved conditions and paging, CSV and JSON exports, SQL and PL/SQL execution, named binds, rollback and cancellation).`);
}

main().catch(cause => { console.error(cause); process.exitCode = 1; });
