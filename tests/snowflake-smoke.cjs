const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { chromium } = require(process.env.STACKPORT_PLAYWRIGHT_PATH || 'playwright');
const { chooseDatabase } = require('./database-picker.cjs');
const { openFromObjectSearch } = require('./relational-object-search.cjs');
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
    await schemas.getByRole('button', { name: '검색' }).click();
    await schemas.getByRole('button', { name: schema, exact: true }).click();

    const objects = workspace.getByRole('region', { name: 'Snowflake 테이블과 뷰 목록' });
    await objects.getByRole('searchbox').fill(object);
    await objects.getByRole('button', { name: '검색' }).click();
    const catalogObject = objects.getByText(object, { exact: true });
    const kind = await catalogObject.locator('..').locator('small').innerText();
    const detail = await openFromObjectSearch(page, workspace, 'Snowflake', {
      schema, name: object, kind, term: object, scope: schema,
    });
    const preview = detail.getByRole('table', { name: 'Snowflake 데이터 미리보기' });
    await preview.locator('tbody tr').first().waitFor();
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

async function main() {
  assert.ok(account && database && schema && object && token, 'Snowflake test account, database, schema, object and token are required.');
  assert.ok(auth === 'pat' || auth === 'oauth');
  const browser = await chromium.connectOverCDP(process.env.STACKPORT_CDP_URL || 'http://127.0.0.1:9369');
  try {
    await verify(browser.contexts()[0].pages()[0]);
    console.log(`Snowflake Windows E2E passed (live login, scoped object search, catalog, preview, columns and SQL execution${testDefinition ? ', object definition' : ''}${testExport ? ', and result export' : ''}).`);
  } finally {
    await browser.close();
  }
}

main().catch(error => {
  const message = error.stack || String(error);
  console.error(token ? message.replaceAll(token, '[redacted]') : message);
  process.exitCode = 1;
});
