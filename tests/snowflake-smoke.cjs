const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { chromium } = require(process.env.STACKPORT_PLAYWRIGHT_PATH || 'playwright');
const { chooseDatabase } = require('./database-picker.cjs');
const { openFromObjectSearch } = require('./relational-object-search.cjs');
const { openFromValueSearch } = require('./relational-value-search.cjs');
const { verifyDefinitionPanel } = require('./relational-definition.cjs');
const { verifyDictionary } = require('./relational-dictionary.cjs');

const account = process.env.STACKPORT_SNOWFLAKE_TEST_ACCOUNT;
const database = process.env.STACKPORT_SNOWFLAKE_TEST_DATABASE;
const schema = process.env.STACKPORT_SNOWFLAKE_TEST_SCHEMA;
const object = process.env.STACKPORT_SNOWFLAKE_TEST_OBJECT;
const warehouse = process.env.STACKPORT_SNOWFLAKE_TEST_WAREHOUSE;
const role = process.env.STACKPORT_SNOWFLAKE_TEST_ROLE;
const token = process.env.STACKPORT_SNOWFLAKE_TEST_TOKEN;
const auth = process.env.STACKPORT_SNOWFLAKE_TEST_AUTH || 'pat';
const testDefinition = process.env.STACKPORT_SNOWFLAKE_TEST_DEFINITION === '1';
const testExport = process.env.STACKPORT_SNOWFLAKE_TEST_EXPORT === '1';
const mockDiagram = process.env.STACKPORT_SNOWFLAKE_TEST_MOCK_DIAGRAM === '1';

async function verify(page) {
  page.setDefaultTimeout(55_000);
  await chooseDatabase(page, 'Snowflake');
  const profile = page.getByRole('dialog', { name: 'Snowflake 연결 추가', exact: true });
  await profile.getByLabel('연결 이름').fill('Snowflake 실제 서버 검증');
  await profile.getByLabel('계정 식별자 또는 호스트').fill(account);
  await profile.getByLabel('데이터베이스 이름').fill(database);
  if (warehouse) await profile.getByLabel('웨어하우스 (선택)').fill(warehouse);
  if (role) await profile.getByLabel('역할 (선택)').fill(role);
  await profile.getByLabel('인증 방식', { exact: true }).selectOption(auth);
  await profile.getByRole('button', { name: '저장', exact: true }).click();
  await profile.waitFor({ state: 'detached' });

  const workspace = page.getByRole('region', { name: 'Snowflake 작업 공간', exact: true });
  await workspace.getByRole('button', { name: 'Snowflake 연결', exact: true }).click();
  const login = page.getByRole('dialog', { name: 'Snowflake 연결', exact: true });
  const label = auth === 'pat' ? 'Snowflake 액세스 토큰 (PAT)' : 'Snowflake OAuth 액세스 토큰';
  await login.getByLabel(label, { exact: true }).fill(token);
  await login.getByRole('button', { name: '연결', exact: true }).click();
  await login.waitFor({ state: 'detached' });
  try {
    const schemas = workspace.getByRole('region', { name: 'Snowflake 스키마 목록' });
    await schemas.getByRole('searchbox').fill(schema);
    await schemas.getByRole('button', { name: '검색', exact: true }).click();
    await schemas.getByRole('button', { name: schema, exact: true }).click();
    // Run only when an explicit fixture column and expected value are supplied.
    const column = process.env.STACKPORT_SNOWFLAKE_TEST_SEARCH_COLUMN;
    const term = process.env.STACKPORT_SNOWFLAKE_TEST_SEARCH_VALUE;
    if (column || term) {
      assert.ok(column && term, 'Set both Snowflake search fixture fields');
      await openFromValueSearch(page, workspace, 'Snowflake', { schema, table: object, column, term });
    }

    const objects = workspace.getByRole('region', { name: 'Snowflake 테이블과 뷰 목록' });
    await objects.getByRole('searchbox').fill(object);
    await objects.getByRole('button', { name: '검색', exact: true }).click();
    const catalogObject = objects.getByText(object, { exact: true });
    const kind = await catalogObject.locator('..').locator('small').innerText();
    const detail = await openFromObjectSearch(page, workspace, 'Snowflake', {
      schema, name: object, kind, term: object, scope: schema,
    });
    const preview = detail.getByRole('table', { name: 'Snowflake 데이터 미리보기' });
    await preview.locator('tbody tr').first().waitFor();
    // Opt in with a schema.table whose key the first preview row references.
    const parent = process.env.STACKPORT_SNOWFLAKE_TEST_PARENT;
    if (parent) await verifyRelations(page, preview, parent);
    if (testExport) await verifyExport(page, detail);
    await detail.getByRole('button', { name: '열 구조', exact: true }).click();
    await detail.getByRole('table', { name: 'Snowflake 열 구조' }).getByRole('rowheader').first().waitFor();
    const firstColumn = await detail.getByRole('table', { name: 'Snowflake 열 구조' }).getByRole('rowheader').first().innerText();
    await verifyDictionary(page, workspace, 'Snowflake', { columns: [firstColumn] });
    if (testDefinition) await verifyDefinitionPanel(page, detail, 'Snowflake');
    const mode = workspace.getByRole('group', { name: 'Snowflake 작업 보기' });
    await mode.getByRole('button', { name: 'SQL 편집기', exact: true }).click();
    const editor = workspace.getByRole('region', { name: 'Snowflake SQL 편집기', exact: true });
    const sqlText = editor.getByRole('textbox', { name: 'Snowflake SQL 문장', exact: true });
    await sqlText.fill(
      "SELECT 12345678901234567890123456789012345678 AS VALUE;\nSELECT '다음 결과' AS VALUE;",
    );
    await editor.getByRole('button', { name: '전체 실행', exact: true }).click();
    const grid = editor.getByRole('table', { name: 'Snowflake SQL 결과 표', exact: true });
    await grid.getByText('12345678901234567890123456789012345678', { exact: true }).waitFor();
    await editor.getByRole('combobox', { name: '문장 결과' }).selectOption('1');
    await grid.getByText('다음 결과', { exact: true }).waitFor();

    const exact = '12345678901234567890123456789012.345678';
    await sqlText.fill('SELECT ?::VARCHAR AS NOTE, ?::NUMBER(38,6) AS EXACT, ?::VARCHAR IS NULL AS IS_MISSING');
    await editor.getByRole('button', { name: '매개변수 실행', exact: true }).click();
    const binding = page.getByRole('dialog', { name: 'Snowflake SQL 바인드 변수', exact: true });
    await binding.getByLabel('?1 값', { exact: true }).fill("한글 '?' 🚀");
    await binding.getByLabel('?2 형식', { exact: true }).selectOption('decimal');
    await binding.getByLabel('?2 값', { exact: true }).fill(exact);
    await binding.getByLabel('?3 형식', { exact: true }).selectOption('null');
    await binding.getByRole('button', { name: '매개변수로 실행', exact: true }).click();
    await grid.getByText("한글 '?' 🚀", { exact: true }).waitFor();
    await grid.getByText(exact, { exact: true }).waitFor();
    await grid.getByText('true', { exact: true }).waitFor();
  } finally {
    await workspace.getByRole('button', { name: 'Snowflake 연결 끊기', exact: true }).click();
  }
}

async function verifyRelations(page, preview, parent) {
  const child = schema + '.' + object;
  const button = (scope, name) => scope.getByRole('button', { name, exact: true });
  const dialog = page.getByRole('dialog', { name: '참조 탐색', exact: true });
  const target = name => dialog.getByRole('table', { name: name + ' 관련 행', exact: true });
  await button(preview, '1행 참조 탐색').click();
  await button(dialog, '부모 ' + parent + ' 열기').click();
  await button(target(parent), '1행 참조 탐색').click();
  await button(dialog, '자식 ' + child + ' 열기').click();
  await button(target(child), '1행 참조 탐색').waitFor();
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'detached' });
}

async function verifyExport(page, detail) {
  const folder = fs.mkdtempSync(path.join(process.env.STACKPORT_TEST_ROOT || os.tmpdir(), 'stackport-snowflake-export-'));
  const destination = path.join(folder, 'result.json');
  try {
    await detail.getByRole('button', { name: '결과 내보내기', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: '결과 내보내기', exact: true });
    await dialog.getByLabel('파일 형식').selectOption('JSON');
    await dialog.getByLabel('새 JSON 파일 경로', { exact: true }).fill(destination);
    await dialog.getByRole('button', { name: 'JSON 저장', exact: true }).click();
    await dialog.waitFor({ state: 'detached', timeout: 305_000 });
    const report = JSON.parse(fs.readFileSync(destination, 'utf8'));
    assert.equal(report.format, 'stackport.snowflake-results');
    assert.equal(report.version, 1);
    assert.ok(report.columns.length > 0 && report.rows.length > 0);
    assert.ok(report.rows.every(row => row.length === report.columns.length));
    await detail.getByRole('status').getByText(/JSON 저장 완료/).waitFor();
  } finally {
    if (fs.existsSync(destination)) fs.unlinkSync(destination);
    fs.rmdirSync(folder);
  }
}

async function verifyMockDiagram(page) {
  page.setDefaultTimeout(15_000);
  const project = await page.evaluate(() => window.__TAURI_INTERNALS__.invoke('create_project', { name: 'Snowflake 관계도 검증' }));
  await assert.rejects(page.evaluate(() => window.__TAURI_INTERNALS__.invoke('snowflake_schema_diagram', {
    id: 'closed-snowflake-fixture', schema: 'SALES', object: null,
  })), /Snowflake 연결이 닫혔습니다/);
  await assert.rejects(page.evaluate(projectId => window.__TAURI_INTERNALS__.invoke('snowflake_model_baseline', {
    id: 'closed-snowflake-fixture', schema: 'SALES', projectId,
  }), project.id), /Snowflake 연결이 닫혔습니다/);
  for (const command of ['preview_snowflake_model_changes', 'review_snowflake_model_changes']) {
    await assert.rejects(page.evaluate(({ command, projectId }) => window.__TAURI_INTERNALS__.invoke(command, {
      id: 'closed-snowflake-fixture', schema: 'SALES', projectId, fingerprint: 'a'.repeat(64),
      document: { format: 2, kind: 'physical', engine: 'snowflake', name: 'fixture', entities: [], relationships: [] },
      changes: [{ operation: 'change_comment', entity: crypto.randomUUID(), column: crypto.randomUUID() }],
    }), { command, projectId: project.id }), /Snowflake 연결이 닫혔습니다/);
  }
  for (const command of ['apply_snowflake_model_sync', 'cancel_snowflake_model_sync']) {
    await assert.rejects(page.evaluate(command => window.__TAURI_INTERNALS__.invoke(command, {
      id: 'closed-snowflake-fixture', token: crypto.randomUUID(), confirmed: true, production: 'PROD',
    }), command), /Snowflake 연결이 닫혔습니다/);
  }
  await page.reload();
  await page.getByLabel('프로젝트', { exact: true }).selectOption(project.id);
  await page.evaluate(projectId => {
    const bridge = window.__TAURI_INTERNALS__;
    const fetchNative = window.fetch.bind(window);
    const catalogObject = (schema, name) => ({ id: JSON.stringify([schema, name]), schema, name, kind: 'table' });
    const orders = catalogObject('SALES', 'Order Detail');
    const header = catalogObject('ARCHIVE', 'Order Header');
    const standalone = catalogObject('SALES', 'Standalone');
    const column = (name, position = 0) => ({ name, declared_type: 'NUMBER(18,0)', primary_key_position: position });
    const table = ({ id, schema, name }, columns, foreign_keys = [], hybrid = false) => ({
      id, name: id, source: { schema, name }, label: `"${schema}"."${name}"`, columns, foreign_keys, hybrid,
    });
    const link = (id, sequence, from_column, to_column, target_table, name) => ({
      id, sequence, from_column, to_column, target_table, name, on_delete: 'NO ACTION', on_update: 'NO ACTION',
    });
    let comparisonReads = 0;
    let reviews = 0;
    let pendingReview = null;
    let applied = false;
    const target = '"DIAGRAM_DB"."SALES"."Standalone"';
    const commands = {
      snowflake_credential_status: () => ({ supported: true, stored: false, usable: false }),
      open_snowflake: () => ({ id: 'snowflake-fixture', database: 'DIAGRAM_DB', version: 'fixture', context: 'READER / WH' }),
      close_snowflake: () => null,
      snowflake_schemas: () => ({ items: ['SALES', 'ARCHIVE'], has_next: false }),
      snowflake_objects: ({ schema }) => ({ items: schema === 'SALES' ? [orders, standalone] : [header], has_next: false }),
      snowflake_columns: ({ object }) => ({ items: object === header.id
        ? [{ name: 'TENANT', data_type: 'NUMBER(18,0)', nullable: false, identity: false }] : [], has_next: false }),
      snowflake_schema_diagram: ({ id, schema, object }) => {
        if (id !== 'snowflake-fixture' || schema !== 'SALES' || (object !== orders.id && object !== null)) {
          throw new Error('Wrong Snowflake diagram scope');
        }
        return [
          table(orders, [column('TENANT_REF'), column('REVISION_REF'), column('PRIVATE_REF')], [
            link(0, 1, 'REVISION_REF', 'REVISION', header.id, 'FK_HEADER'),
            link(0, 0, 'TENANT_REF', 'TENANT', header.id, 'FK_HEADER'),
            link(1, 0, 'PRIVATE_REF', null, 'missing:private', 'FK_PRIVATE'),
          ]),
          table(header, [column('TENANT', 1), column('REVISION', 2)]),
          ...(object === null ? [{
            ...table(standalone, [
              { ...column('ID', 1), identity: 'by_default', not_null: true,
                snowflake_identity: { start: '9007199254740993', increment: '3', ordered: true } },
              { ...column('LABEL'), declared_type: 'VARCHAR(40)', default_sql: "'O''Brien'", comment: '표시 이름' },
              { ...column('STATUS'), declared_type: 'VARCHAR(16)' },
            ], [], true),
            primary_key_name: 'PK_STANDALONE',
            constraints: [{ kind: 'unique', name: 'UQ_LABEL', columns: ['LABEL'] }],
            indexes: [{ name: 'IX_STATUS', unique: false,
              columns: [{ column: 'STATUS', descending: false }], include: ['LABEL'] }],
          }] : []),
        ];
      },
      snowflake_model_baseline: ({ id, schema, projectId: selectedProject }) => {
        if (selectedProject !== projectId) throw new Error('Wrong Snowflake model project');
        const tables = commands.snowflake_schema_diagram({ id, schema, object: null });
        const modelTable = tables.find(table => table.id === standalone.id);
        modelTable.columns.find(column => column.name === 'LABEL').comment = applied ? '변경 반영' : 'Snowflake에서 변경';
        modelTable.columns.find(column => column.name === 'ID').snowflake_identity.increment = '9';
        const coverage = table => ({
          table_kind_known: true, primary_key_known: true, unique_keys_known: true, checks_known: true,
          foreign_keys_known: table.id !== orders.id, unconfirmed_foreign_keys: table.id === orders.id ? [1] : [],
          indexes_known: true, complete_definition: table.id !== orders.id,
        });
        return { database: 'DIAGRAM_DB', schema, tables, occupied_names: [orders.name, standalone.name],
          coverage: { [orders.id]: coverage(orders), [standalone.id]: coverage(standalone) },
          fingerprint: (applied ? 'c' : ++comparisonReads === 1 ? 'a' : 'b').repeat(64) };
      },
      preview_snowflake_model_changes: ({ id, projectId: selectedProject, schema, fingerprint, document, changes }) => {
        const entity = document.entities.find(item => item.name === standalone.name && item.schema === standalone.schema);
        const column = entity.columns.find(item => item.name === 'LABEL');
        if (id !== 'snowflake-fixture' || selectedProject !== projectId || schema !== 'SALES' || fingerprint !== 'a'.repeat(64) ||
            document.engine !== 'snowflake' || column.comment !== '모델에서 편집' || changes.length !== 1 ||
            changes[0].operation !== 'change_comment' || changes[0].entity !== entity.id || changes[0].column !== column.id) {
          throw new Error('Unexpected Snowflake change selection');
        }
        return `ALTER TABLE "DIAGRAM_DB"."SALES"."Standalone" ALTER COLUMN "LABEL" COMMENT '모델에서 편집';\n`;
      },
      review_snowflake_model_changes: ({ id, projectId: selectedProject, schema, fingerprint, document, changes }) => {
        const entity = document.entities.find(item => item.name === standalone.name && item.schema === standalone.schema);
        const expected = [['LABEL', '변경 반영'], ['STATUS', '운영 상태']];
        if (id !== 'snowflake-fixture' || selectedProject !== projectId || schema !== 'SALES' || fingerprint !== 'b'.repeat(64) ||
            document.engine !== 'snowflake' || pendingReview || applied || changes.length !== expected.length ||
            !expected.every(([name, comment]) => {
              const column = entity.columns.find(item => item.name === name);
              return column.comment === comment && changes.some(change => change.operation === 'change_comment' &&
                change.entity === entity.id && change.column === column.id);
            })) {
          throw new Error('Unexpected or uncancelled Snowflake review');
        }
        pendingReview = `snowflake-review-${++reviews}`;
        return { token: pendingReview, objects: [standalone.name], statements: 2, requires_production_confirmation: true,
          sql: expected.map(([name, comment]) => `ALTER TABLE ${target} ALTER COLUMN "${name}" COMMENT '${comment}';`).join('\n') };
      },
      cancel_snowflake_model_sync: ({ id, token }) => {
        if (id === 'snowflake-fixture' && pendingReview === token) pendingReview = null;
        return null;
      },
      apply_snowflake_model_sync: ({ id, token, confirmed, production }) => {
        if (id !== 'snowflake-fixture' || !pendingReview || token !== pendingReview || reviews !== 2 || !confirmed || production !== 'PROD' || applied) {
          throw new Error('Snowflake confirmation or review token missing');
        }
        pendingReview = null;
        applied = true;
        return { statements: [
          { position: 1, table: standalone.name, member: 'LABEL', operation: '열 주석 변경', status: 'applied', detail: null },
          { position: 2, table: standalone.name, member: 'STATUS', operation: '열 주석 변경', status: 'unconfirmed', detail: '변경 요청에 대한 응답이 없습니다.' },
        ], audit_warning: true };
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
  await chooseDatabase(page, 'Snowflake');
  const profile = page.getByRole('dialog', { name: 'Snowflake 연결 추가', exact: true });
  await profile.getByLabel('연결 이름').fill('Snowflake 관계도 픽스처');
  await profile.getByLabel('계정 식별자 또는 호스트').fill('test-fixture');
  await profile.getByLabel('데이터베이스 이름').fill('DIAGRAM_DB');
  await profile.getByLabel('환경').selectOption('PROD');
  await profile.getByRole('button', { name: '저장', exact: true }).click();
  await profile.waitFor({ state: 'detached' });
  const workspace = page.getByRole('region', { name: 'Snowflake 작업 공간', exact: true });
  await workspace.getByRole('button', { name: 'Snowflake 연결', exact: true }).click();
  const login = page.getByRole('dialog', { name: 'Snowflake 연결', exact: true });
  await login.getByLabel('Snowflake 액세스 토큰 (PAT)', { exact: true }).fill('synthetic-local-fixture');
  await login.getByPlaceholder('PROD', { exact: true }).fill('PROD');
  await login.getByRole('button', { name: '연결', exact: true }).click();
  await login.waitFor({ state: 'detached' });
  await workspace.getByRole('button', { name: 'SALES', exact: true }).click();
  await workspace.getByRole('button', { name: 'Order Detail 테이블', exact: true }).click();
  await workspace.getByRole('button', { name: '관계도', exact: true }).click();
  const diagram = page.getByRole('dialog', { name: 'Snowflake 관계도', exact: true });
  const tables = diagram.getByRole('complementary', { name: '관계도 테이블 목록' });
  const scope = diagram.getByLabel('관계도 조회 범위', { exact: true });
  await tables.getByRole('button', { name: '"SALES"."Order Detail"', exact: true, pressed: true }).waitFor();
  assert.equal(await scope.inputValue(), 'table');
  await diagram.getByText('FK_HEADER', { exact: true }).click();
  assert.deepEqual(await diagram.locator('.erd-relations details[open] li').allTextContents(),
    ['TENANT_REF → TENANT', 'REVISION_REF → REVISION']);
  await diagram.getByText('선언 전용', { exact: true }).first().waitFor();
  await scope.selectOption('schema');
  await tables.getByRole('button', { name: '"SALES"."Standalone"', exact: true }).waitFor();
  await diagram.getByRole('button', { name: '스키마 분석', exact: true }).click();
  const analysis = page.getByRole('dialog', { name: '스키마 분석', exact: true });
  await analysis.getByText('참조 대상 테이블을 확인할 수 없음', { exact: true }).waitFor();
  await analysis.getByRole('button', { name: '닫기', exact: true }).click();
  await diagram.getByRole('button', { name: '관계도 내보내기', exact: true }).click();
  const exportDialog = page.getByRole('dialog', { name: '관계도 내보내기', exact: true });
  const folder = fs.mkdtempSync(path.join(process.env.STACKPORT_TEST_ROOT || os.tmpdir(), 'snowflake-erd-'));
  const file = path.join(folder, 'diagram.svg');
  try {
    await exportDialog.getByLabel('새 파일 경로', { exact: true }).fill(file);
    await exportDialog.getByRole('button', { name: '새 파일에 저장', exact: true }).click();
    await exportDialog.getByRole('status').getByText('관계도를 저장했습니다.', { exact: true }).waitFor();
    const svg = fs.readFileSync(file, 'utf8');
    assert.match(svg, /FK_HEADER.*선언 전용/);
    assert.match(svg, /조회할 수 없는 참조 테이블/);
  } finally {
    if (fs.existsSync(file)) fs.unlinkSync(file);
    fs.rmdirSync(folder);
  }
  await exportDialog.getByRole('button', { name: '닫기', exact: true }).click();
  await tables.getByRole('button', { name: '"ARCHIVE"."Order Header"', exact: true }).click();
  await diagram.getByRole('button', { name: '테이블 열기', exact: true }).click();
  await workspace.getByRole('heading', { name: 'Order Header', exact: true }).waitFor();
  await workspace.getByRole('table', { name: 'Snowflake 열 구조' }).getByText('TENANT', { exact: true }).waitFor();

  await workspace.getByRole('button', { name: 'SALES', exact: true }).click();
  await workspace.getByRole('button', { name: 'Order Detail 테이블', exact: true }).click();
  await workspace.getByRole('button', { name: '관계도', exact: true }).click();
  await diagram.getByLabel('관계도 조회 범위', { exact: true }).selectOption('schema');
  await tables.getByRole('button', { name: '"SALES"."Standalone"', exact: true }).waitFor();
  await diagram.getByRole('button', { name: '모델로 가져오기', exact: true }).click();
  const importer = page.getByRole('dialog', { name: '스키마를 모델로 가져오기', exact: true });
  await importer.getByLabel('모델 이름', { exact: true }).fill('Snowflake 주문 모델');
  await importer.getByRole('status').getByText('테이블 3개 · 관계 1개', { exact: true }).waitFor();
  await importer.getByText('하이브리드 테이블', { exact: true }).waitFor();
  await importer.getByRole('button', { name: '모델 만들기', exact: true }).click();
  const model = page.getByRole('region', { name: '모델 문서 편집', exact: true });
  await model.getByRole('heading', { name: 'Snowflake 주문 모델', exact: true }).waitFor();
  await model.getByLabel('편집할 엔터티', { exact: true }).selectOption({ label: '"SALES"."Standalone"' });
  assert.equal(await model.getByRole('combobox', { name: /Snowflake 테이블 종류/ }).inputValue(), 'hybrid');
  assert.equal(await model.getByLabel('자동 증가 시작값', { exact: true }).inputValue(), '9007199254740993');
  await model.getByLabel('자동 증가 간격', { exact: true }).fill('9');
  await model.getByRole('button', { name: '새 버전 저장', exact: true }).click();
  await model.getByText(/버전 2/).first().waitFor();
  await model.getByRole('button', { name: 'DDL 미리보기', exact: true }).click();
  const ddl = page.getByRole('dialog', { name: '모델 DDL 미리보기', exact: true });
  await ddl.getByText(/테이블 생성 3개 · 외래 키 1개/).waitFor();
  const sql = await ddl.getByLabel('생성 SQL 원문', { exact: true }).textContent();
  assert.match(sql, /CREATE HYBRID TABLE "SALES"\."Standalone"/);
  assert.match(sql, /AUTOINCREMENT START 9007199254740993 INCREMENT 9 ORDER/);
  assert.match(sql, /DEFAULT 'O''Brien' COMMENT '표시 이름'/);
  assert.match(sql, /INDEX "IX_STATUS" \("STATUS"\) INCLUDE \("LABEL"\)/);
  assert.match(sql, /FOREIGN KEY \("TENANT_REF", "REVISION_REF"\) REFERENCES "ARCHIVE"\."Order Header" \("TENANT", "REVISION"\)/);
  assert.doesNotMatch(sql, /FK_PRIVATE|BEGIN;/);
  const sqlFolder = fs.mkdtempSync(path.join(process.env.STACKPORT_TEST_ROOT || os.tmpdir(), 'snowflake-ddl-'));
  const sqlFile = path.join(sqlFolder, 'orders.sql');
  const changesFile = path.join(sqlFolder, 'changes.sql');
  try {
    await ddl.getByRole('button', { name: '정의 파일 저장', exact: true }).click();
    const save = page.getByRole('dialog', { name: 'SQL 파일로 저장', exact: true });
    await save.getByLabel('새 SQL 파일 경로', { exact: true }).fill(sqlFile);
    await save.getByRole('button', { name: '새 파일에 저장', exact: true }).click();
    await save.waitFor({ state: 'detached' });
    assert.equal(fs.readFileSync(sqlFile, 'utf8'), sql);
    await ddl.getByRole('button', { name: '닫기', exact: true }).click();
    await model.getByRole('button', { name: '모델 닫기', exact: true }).click();
    await page.getByRole('button', { name: 'SQL DDL 가져오기', exact: true }).click();
    const sqlImport = page.getByRole('dialog', { name: 'SQL DDL 가져오기', exact: true });
    await sqlImport.getByLabel('SQL DDL 파일 경로', { exact: true }).fill(sqlFile);
    await sqlImport.getByLabel('SQL 방언').selectOption('snowflake');
    await sqlImport.getByRole('button', { name: '구조 읽기', exact: true }).click();
    await importer.getByRole('status').getByText('테이블 3개 · 관계 1개', { exact: true }).waitFor();
    await importer.getByLabel('모델 이름', { exact: true }).fill('Snowflake SQL 가져오기');
    await importer.getByRole('button', { name: '모델 만들기', exact: true }).click();
    await model.getByRole('heading', { name: 'Snowflake SQL 가져오기', exact: true }).waitFor();
    await model.getByRole('button', { name: 'DDL 미리보기', exact: true }).click();
    await ddl.getByText(/테이블 생성 3개 · 외래 키 1개/).waitFor();
    assert.equal(await ddl.getByLabel('생성 SQL 원문', { exact: true }).textContent(), sql);
    await ddl.getByRole('button', { name: '닫기', exact: true }).click();
    await model.getByLabel('편집할 엔터티', { exact: true }).selectOption({ label: '"SALES"."Standalone"' });
    const labelColumn = model.getByRole('group', { name: '속성 2', exact: true });
    assert.equal(await labelColumn.getByLabel('속성 이름', { exact: true }).inputValue(), 'LABEL');
    const labelComment = labelColumn.getByLabel(/^열 주석/);
    const comparison = page.getByRole('dialog', { name: '모델 비교', exact: true });
    const openComparison = async () => {
      await model.getByRole('button', { name: '모델 비교', exact: true }).click();
      await comparison.getByLabel('비교 기준', { exact: true }).selectOption('snowflake');
      await comparison.getByLabel('기준 스키마', { exact: true }).selectOption('SALES');
      await comparison.getByLabel('공통 기준 버전', { exact: true }).selectOption('1');
    };
    await labelComment.fill('모델에서 편집');
    await openComparison();
    const compare = comparison.getByRole('button', { name: '비교', exact: true });
    const selectTable = async () => {
      await comparison.getByRole('status').getByText(/DIAGRAM_DB\.SALES/).waitFor();
      await comparison.getByText(/일부 정의를 확인할 수 없는 테이블 1개/).waitFor();
      await comparison.getByRole('button', { name: /Standalone/ }).click();
    };
    const review = async (saveChanges) => {
      await compare.click();
      await selectTable();
      const conflict = comparison.getByRole('row', { name: /열 · LABEL.*충돌/ });
      await conflict.getByText(/Snowflake에서 변경/).waitFor();
      if (saveChanges) {
        const include = conflict.getByRole('checkbox', { name: /LABEL 변경 SQL에 포함/ });
        await include.check();
        await comparison.getByRole('button', { name: '변경 DDL 미리보기 (1개)', exact: true }).click();
        const panel = comparison.getByRole('region', { name: 'Snowflake 변경 SQL', exact: true });
        const script = await panel.getByLabel('변경 SQL 원문', { exact: true }).textContent();
        assert.equal(script, `ALTER TABLE "DIAGRAM_DB"."SALES"."Standalone" ALTER COLUMN "LABEL" COMMENT '모델에서 편집';\n`);
        await panel.getByRole('button', { name: '정의 파일 저장', exact: true }).click();
        await save.getByLabel('새 SQL 파일 경로', { exact: true }).fill(changesFile);
        await save.getByRole('button', { name: '새 파일에 저장', exact: true }).click();
        await save.waitFor({ state: 'detached' });
        assert.equal(fs.readFileSync(changesFile, 'utf8'), script);
        await include.uncheck();
        await panel.waitFor({ state: 'detached' });
      }
      await comparison.getByRole('button', { name: '모델 병합', exact: true }).click();
      await conflict.getByRole('checkbox', { name: /LABEL 병합에 포함/ }).check();
      await comparison.getByRole('button', { name: '병합 미리보기', exact: true }).click();
      await comparison.getByRole('button', { name: '초안에 반영', exact: true }).click();
    };
    await review(true);
    await comparison.getByRole('alert').filter({ hasText: 'Snowflake 스키마 정의가 달라졌습니다. 다시 비교하세요.' }).waitFor();
    await review(false);
    await comparison.waitFor({ state: 'detached' });
    await model.getByRole('status').filter({ hasText: '선택한 항목을 모델 초안에 병합했습니다.' }).waitFor();
    assert.equal(await labelComment.inputValue(), 'Snowflake에서 변경');
    await labelComment.fill('변경 반영');
    await model.getByRole('group', { name: '속성 3', exact: true }).getByLabel(/^열 주석/).fill('운영 상태');
    await openComparison();
    await compare.click();
    await selectTable();
    const selectLabel = comparison.getByRole('checkbox', { name: /LABEL 변경 SQL에 포함/ });
    const selectStatus = comparison.getByRole('checkbox', { name: /STATUS 변경 SQL에 포함/ });
    const startReview = comparison.getByRole('button', { name: 'Snowflake 적용 검토', exact: true });
    assert.equal(await startReview.isDisabled(), true);
    await selectLabel.check();
    await selectStatus.check();
    await startReview.click();
    const sync = page.getByRole('dialog', { name: 'Snowflake 모델 변경 적용', exact: true });
    for (const value of ['PROD', 'Snowflake 관계도 픽스처', 'DIAGRAM_DB', 'SALES', 'Standalone']) {
      await sync.getByText(value, { exact: true }).waitFor();
    }
    await sync.getByText('테이블 1개 · DDL 2문', { exact: true }).waitFor();
    await sync.getByText(/Snowflake에서 데이터를 백업/).waitFor();
    await sync.getByText(/중간에 실패해도/).waitFor();
    assert.match(await sync.getByLabel('적용할 SQL', { exact: true }).textContent(), /"LABEL" COMMENT '변경 반영';\n.*"STATUS" COMMENT '운영 상태';/);
    await sync.getByRole('button', { name: '비교로 돌아가기', exact: true }).click();
    await sync.waitFor({ state: 'detached' });
    await startReview.click();
    const apply = sync.getByRole('button', { name: '선택한 변경 적용', exact: true });
    const production = sync.getByLabel('운영 환경 확인', { exact: true });
    if (process.env.STACKPORT_TEST_MODEL_APPLY_SCREENSHOT) {
      await sync.screenshot({ path: process.env.STACKPORT_TEST_MODEL_APPLY_SCREENSHOT });
    }
    const viewport = await page.context().newCDPSession(page);
    try {
      await viewport.send('Emulation.setDeviceMetricsOverride', {
        width: 400, height: 720, deviceScaleFactor: 1, mobile: false,
      });
      await apply.scrollIntoViewIfNeeded();
      assert.ok(await sync.evaluate(dialog => dialog.scrollWidth <= dialog.clientWidth));
      const [bounds, action] = await Promise.all([sync.boundingBox(), apply.boundingBox()]);
      assert.ok(bounds && action && bounds.x >= 0 && bounds.x + bounds.width <= 400 &&
        action.x >= bounds.x && action.x + action.width <= bounds.x + bounds.width &&
        action.y >= 0 && action.y + action.height <= 720);
      if (process.env.STACKPORT_TEST_MODEL_APPLY_SCREENSHOT) {
        await sync.screenshot({ path: path.join(path.dirname(process.env.STACKPORT_TEST_MODEL_APPLY_SCREENSHOT), 'review-narrow.png') });
      }
    } finally {
      await viewport.send('Emulation.clearDeviceMetricsOverride');
      await viewport.detach();
    }
    await production.fill('PROD');
    assert.equal(await apply.isDisabled(), true);
    await production.fill('prod');
    await sync.getByRole('checkbox', { name: '대상 스키마와 적용할 SQL을 검토했습니다.', exact: true }).check();
    assert.equal(await apply.isDisabled(), true);
    await production.fill('PROD');
    await apply.click();
    await sync.waitFor({ state: 'detached' });
    const report = comparison.getByRole('region', { name: 'Snowflake 변경 적용 결과', exact: true });
    await report.getByRole('status').filter({ hasText: '확정 및 확인 1문 · 확정 여부 확인 필요 1문' }).waitFor();
    const steps = report.getByRole('list', { name: '문장별 결과' }).getByRole('listitem');
    await steps.filter({ hasText: /Standalone › LABEL.*확정 및 확인/ }).waitFor();
    await steps.filter({ hasText: /Standalone › STATUS.*확정 여부 확인 필요.*응답이 없습니다/ }).waitFor();
    assert.equal(await report.getByText(/SHOW INDEXES/).count(), 0);
    await report.getByText('일부 적용 기록을 저장하지 못했습니다.', { exact: true }).waitFor();
    if (process.env.STACKPORT_TEST_MODEL_COMPARE_SCREENSHOT) {
      await comparison.screenshot({ path: process.env.STACKPORT_TEST_MODEL_COMPARE_SCREENSHOT });
    }
    await selectTable();
    assert.equal(await selectLabel.count(), 0);
    assert.equal(await selectStatus.isChecked(), false);
    assert.equal(await startReview.isDisabled(), true);
  } finally {
    if (fs.existsSync(changesFile)) fs.unlinkSync(changesFile);
    if (fs.existsSync(sqlFile)) fs.unlinkSync(sqlFile);
    fs.rmdirSync(sqlFolder);
  }
}

async function main() {
  if (!mockDiagram) {
    assert.ok(account && database && schema && object && token, 'Snowflake test account, database, schema, object and token are required.');
    assert.ok(auth === 'pat' || auth === 'oauth');
  }
  const browser = await chromium.connectOverCDP(process.env.STACKPORT_CDP_URL || 'http://127.0.0.1:9369');
  try {
    const page = browser.contexts()[0].pages()[0];
    if (mockDiagram) {
      await verifyMockDiagram(page);
      console.log('Snowflake Windows diagram, SQL round-trip, selected DDL export, draft merge and reviewed apply passed with mock responses.');
    } else {
      await verify(page);
      console.log(`Snowflake Windows E2E passed (live login, scoped object search, catalog, preview, columns and SQL execution${testDefinition ? ', object definition' : ''}${testExport ? ', and result export' : ''}).`);
    }
  } finally {
    await browser.close();
  }
}

main().catch(error => {
  const message = error.stack || String(error);
  console.error(token ? message.replaceAll(token, '[redacted]') : message);
  process.exitCode = 1;
});
