/*
 * Opt-in Windows E2E test. It attaches to a separately started, isolated
 * WebView2 instance and uses the real Tauri commands and SQLite adapter.
 * See docs/IMPLEMENTATION.md for setup and security boundaries.
 */
const { chromium } = require(process.env.STACKPORT_PLAYWRIGHT_PATH || 'playwright');
const assert = require('node:assert/strict');
const path = require('path');
const fs = require('fs');
const { createHash, randomUUID } = require('crypto');
const { execFileSync } = require('child_process');
const { chooseDatabase } = require('./database-picker.cjs');
const database = process.env.STACKPORT_TEST_DATABASE;
if (!database) throw new Error('Set STACKPORT_TEST_DATABASE to the isolated fixture path.');
const python = process.env.STACKPORT_TEST_PYTHON || 'python';
function scalar(sql) {
  return execFileSync(python, ['-c', 'import sqlite3,sys; sys.stdout.reconfigure(encoding="utf-8"); db=sqlite3.connect(sys.argv[1]); v=db.execute(sys.argv[2]).fetchone()[0]; print("NULL" if v is None else v); db.close()', database, sql], { encoding: 'utf8' }).trimEnd();
}
function mutateFixture(sql) {
  execFileSync(python, ['-c', 'import sqlite3,sys; db=sqlite3.connect(sys.argv[1]); db.execute(sys.argv[2]); db.commit(); db.close()', database, sql]);
}

async function main() {
  if (process.env.STACKPORT_DATABASE_EXPLORER_ONLY === '1') {
    const { runDatabaseWorkspace } = require('./database-workspace.cjs');
    const { DatabaseSync } = require('node:sqlite');
    return runDatabaseWorkspace(async page => {
      assert.equal(path.resolve(database), path.resolve(process.env.STACKPORT_TEST_ROOT, 'explorer.sqlite'));
      assert.equal(fs.existsSync(database), false);
      const fixture = new DatabaseSync(database);
      fixture.exec('CREATE TABLE orders (id INTEGER PRIMARY KEY);');
      fixture.close();
      await verifyDatabaseExplorer(page);
      console.log('Database explorer passed all eight profiles, duplication, editing, export and import.');
    });
  }
  const browser = await chromium.connectOverCDP(process.env.STACKPORT_CDP_URL || 'http://127.0.0.1:9331');
  const page = browser.contexts().flatMap(context => context.pages())[0];
  if (!page) throw new Error('No WebView2 page found.');
  const errors = [];
  page.on('pageerror', error => errors.push(String(error)));
  if (process.env.STACKPORT_SQLITE_VIEW_ONLY === '1') {
    try { await verifySqliteViewDesigner(page, errors); }
    finally { await browser.close(); }
    return;
  }
  if (process.env.STACKPORT_SQLITE_SEARCH_ONLY === '1') {
    try { await verifySqliteObjectSearch(page, errors); }
    finally { await browser.close(); }
    return;
  }
  if (process.env.STACKPORT_SQLITE_BACKUP_SQL_ONLY === '1') {
    try { await verifySqliteBackupSql(page, errors); }
    finally { await browser.close(); }
    return;
  }
  if (process.env.STACKPORT_SQLITE_FILE_ONLY === '1') {
    try { await verifySqliteFileExecution(page, errors); }
    finally { await browser.close(); }
    return;
  }

  const expectedProject = process.env.STACKPORT_EXPECT_PROJECT;
  const quickButton = page.getByRole('button', { name: '빠른 연결', exact: true });
  const quick = page.getByRole('dialog', { name: '빠른 연결', exact: true });
  const address = quick.getByLabel('연결 주소');
  const initialAddress = 'mysql://operator@fixture.example/catalog';
  if (expectedProject) {
    await page.getByRole('option', { name: expectedProject, exact: true }).waitFor({ state: 'attached' });
    await page.getByRole('button', { name: '새 프로젝트' }).click();
  } else {
    await quickButton.click();
    await address.fill(initialAddress);
    await quick.getByRole('button', { name: '새 프로젝트', exact: true }).click();
  }
  const newProject = page.getByRole('dialog', { name: '새 프로젝트', exact: true });
  await newProject.getByLabel('이름', { exact: true }).fill('E2E 테스트');
  await newProject.getByRole('button', { name: '저장', exact: true }).click();
  if (!expectedProject) {
    await quick.getByRole('button', { name: 'MySQL 계열 연결 등록', exact: true }).waitFor();
    assert.equal(await address.inputValue(), initialAddress);
    await quick.getByRole('button', { name: '취소', exact: true }).click();
  }
  await chooseDatabase(page, 'SQLite');
  await page.getByLabel('이름', { exact: true }).fill('테스트 DB');
  const initialDraft = page.getByRole('dialog', { name: 'SQLite 연결 추가', exact: true });
  const sqliteTest = page.getByRole('dialog', { name: 'SQLite 연결 테스트', exact: true });
  const missing = path.join(path.dirname(database), 'missing-probe.sqlite');
  await initialDraft.getByLabel('SQLite 파일 경로').fill(missing);
  await initialDraft.getByRole('button', { name: '연결 테스트', exact: true }).click();
  await sqliteTest.getByRole('button', { name: '테스트 실행', exact: true }).click();
  await sqliteTest.getByText('DB_CONNECTION_FAILED', { exact: true }).waitFor();
  assert.equal(fs.existsSync(missing), false);
  await page.keyboard.press('Escape');
  await initialDraft.waitFor();
  await page.getByLabel('SQLite 파일 경로').fill(database);
  await initialDraft.getByRole('button', { name: '연결 테스트', exact: true }).click();
  await sqliteTest.getByRole('button', { name: '테스트 실행', exact: true }).click();
  await sqliteTest.getByText('연결 테스트를 통과했습니다.', { exact: true }).waitFor();
  const testProjectId = await page.evaluate(async () => (await window.__TAURI_INTERNALS__.invoke('list_projects'))
    .find(project => project.name === 'E2E 테스트').id);
  assert.deepEqual(await page.evaluate(projectId => window.__TAURI_INTERNALS__.invoke('list_profiles', { projectId }), testProjectId), []);
  await sqliteTest.getByRole('button', { name: '닫기', exact: true }).last().click();
  await page.getByRole('button', { name: '저장' }).click();
  await page.getByRole('dialog').waitFor({ state: 'hidden' });
  async function quickAddress(value) {
    await quickButton.click();
    await address.fill(value);
  }
  await quickButton.click();
  await page.keyboard.press('Escape');
  await quick.waitFor({ state: 'detached' });
  assert.equal(await quickButton.evaluate(button => document.activeElement === button), true);
  await page.keyboard.press('Control+Shift+Q');
  await address.waitFor();
  assert.equal(await address.evaluate(input => document.activeElement === input), true);
  await address.fill('postgres://user:discard-me@127.0.0.1/db');
  await address.press('Enter');
  await quick.getByRole('alert').getByText(/암호/).waitFor();
  assert.equal(await address.getAttribute('aria-invalid'), 'true');
  await address.fill(database);
  await quick.getByRole('button', { name: '테스트 DB DEV', exact: true }).waitFor();
  await address.press('Enter');
  await quick.waitFor({ state: 'detached' });

  await quickAddress(path.join(path.dirname(database), 'new-connection.sqlite'));
  await quick.getByRole('button', { name: 'SQLite 연결 등록', exact: true }).click();
  const sqliteDraft = page.getByRole('dialog', { name: 'SQLite 연결 추가', exact: true });
  assert.equal(await sqliteDraft.getByLabel('SQLite 파일 경로').inputValue(), path.join(path.dirname(database), 'new-connection.sqlite'));
  await sqliteDraft.getByRole('button', { name: '취소', exact: true }).click();
  await quickAddress('postgresql://fixture_reader@[::1]:6432/reporting');
  await quick.getByRole('button', { name: 'PostgreSQL 연결 등록', exact: true }).click();
  const postgresDraft = page.getByRole('dialog', { name: 'PostgreSQL 연결 추가', exact: true });
  assert.equal(await postgresDraft.getByLabel('호스트 이름 또는 IP').inputValue(), '::1');
  assert.equal(await postgresDraft.getByLabel('데이터베이스 이름').inputValue(), 'reporting');
  assert.equal(await postgresDraft.getByLabel('사용자 이름').inputValue(), 'fixture_reader');
  assert.equal(await postgresDraft.getByLabel('포트').inputValue(), '6432');
  await postgresDraft.getByRole('button', { name: '연결 테스트', exact: true }).click();
  await page.getByRole('dialog', { name: 'PostgreSQL 연결 테스트', exact: true }).waitFor();
  await page.keyboard.press('Escape');
  await postgresDraft.getByRole('button', { name: '취소', exact: true }).click();

  for (const [uri, engine, fields] of [
    ['mariadb://analyst@db.example:3307/orders', 'MySQL 계열', {
      '호스트 이름 또는 IP': 'db.example', '포트': '3307', '사용자 이름': 'analyst',
      '시작 데이터베이스 (선택)': 'orders', '전송 방식': 'tls',
    }],
    ['sqlserver://analyst@db.example', 'SQL Server', {
      '호스트 이름 또는 IP': 'db.example', '포트': '1433', '로그인 이름': 'analyst', '데이터베이스 이름': 'master',
    }],
    ['oracle+tcp://analyst@db.example/FREEPDB1', 'Oracle Database', {
      '호스트 이름 또는 IP': 'db.example', '포트': '1521', '서비스 이름': 'FREEPDB1', '전송 방식': 'tcp',
    }],
    ['rediss://analyst@cache.example:6381/4', 'Redis', {
      '호스트 이름 또는 IP': 'cache.example', '포트': '6381', 'DB 번호': '4', 'ACL 사용자 이름': 'analyst', '전송 방식': 'tls',
    }],
    ['mongodb+srv://analyst@cluster.example/metrics', 'MongoDB', {
      'MongoDB 연결 주소': 'mongodb+srv://cluster.example/metrics', '사용자 이름 (선택)': 'analyst', '전송 방식': 'tls',
    }],
    ['snowflake://Team_Example/REPORTING', 'Snowflake', {
      '계정 식별자 또는 호스트': 'team-example.snowflakecomputing.com', '데이터베이스 이름': 'REPORTING', '인증 방식': 'pat',
    }],
  ]) {
    await quickAddress(uri);
    await quick.getByRole('button', { name: `${engine} 연결 등록`, exact: true }).click();
    const draft = page.getByRole('dialog', { name: `${engine} 연결 추가`, exact: true });
    for (const [label, expected] of Object.entries(fields)) {
      const field = label === '전송 방식' ? draft.getByRole('combobox', { name: /^전송 방식/ }) :
        draft.getByLabel(label, { exact: true });
      assert.equal(await field.inputValue(), expected);
    }
    await draft.getByRole('button', { name: '연결 테스트', exact: true }).click();
    await page.getByRole('dialog', { name: `${engine} 연결 테스트`, exact: true }).waitFor();
    await page.keyboard.press('Escape');
    await draft.getByRole('button', { name: '취소', exact: true }).click();
  }

  const sshAddress = 'ssh://operator@127.0.0.1:2222';
  await quickAddress(sshAddress);
  await quick.getByRole('button', { name: 'SSH 연결 준비', exact: true }).click();
  const sshOpen = page.getByRole('dialog', { name: 'SSH 연결', exact: true });
  assert.equal(await sshOpen.getByLabel('호스트 또는 IP').inputValue(), '127.0.0.1');
  assert.equal(await sshOpen.getByLabel('사용자 이름').inputValue(), 'operator');
  assert.equal(await sshOpen.getByLabel('포트').inputValue(), '2222');
  await sshOpen.getByRole('button', { name: '취소', exact: true }).click();
  await quickAddress(sshAddress);
  await quick.getByRole('button', { name: 'SSH 연결 등록', exact: true }).click();
  const sshDraft = page.getByRole('dialog', { name: 'SSH 연결 추가', exact: true });
  assert.equal(await sshDraft.getByLabel('호스트 또는 IP').inputValue(), '127.0.0.1');
  await sshDraft.getByLabel('연결 이름').fill('빠른 연결 검증');
  await sshDraft.getByLabel('환경').selectOption('PROD');
  await sshDraft.getByRole('button', { name: '저장', exact: true }).click();
  const quickSshRow = page.getByRole('button', { name: 'SSH 빠른 연결 검증 연결', exact: true });
  await quickSshRow.waitFor();
  const explorer = page.getByRole('complementary', { name: '작업 공간 탐색기' });
  const explorerSearch = explorer.getByRole('searchbox', { name: '탐색기 검색' });
  const sshGroup = explorer.getByRole('button', { name: 'SSH', exact: true });
  await sshGroup.click();
  assert.equal(await sshGroup.getAttribute('aria-expanded'), 'false');
  await quickSshRow.waitFor({ state: 'hidden' });
  await explorerSearch.fill('ＰＲＯＤ 127.0.0.1');
  await explorer.getByRole('status').getByText('연결 1개 · 객체 0개', { exact: true }).waitFor();
  await quickSshRow.waitFor();
  await explorerSearch.press('Escape');
  assert.equal(await explorerSearch.inputValue(), '');
  assert.equal(await sshGroup.getAttribute('aria-expanded'), 'false');
  await quickSshRow.waitFor({ state: 'hidden' });
  await sshGroup.press('Enter');
  await quickSshRow.waitFor();
  await explorerSearch.fill('operator');
  await explorer.getByRole('status').getByText('일치하는 연결이나 객체가 없습니다.').waitFor();
  await explorer.getByRole('button', { name: '탐색기 검색 지우기', exact: true }).click();
  assert.equal(await explorerSearch.evaluate(input => document.activeElement === input), true);
  await quickAddress('127.0.0.1:2222');
  await quick.getByRole('button', { name: '빠른 연결 검증 PROD', exact: true }).click();
  assert.equal(await sshOpen.getByLabel('호스트 또는 IP').isDisabled(), true);
  await sshOpen.getByText('PROD', { exact: true }).waitFor();
  await sshOpen.getByRole('button', { name: '취소', exact: true }).click();
  await page.getByRole('button', { name: '빠른 연결 검증 SSH 연결 삭제', exact: true }).click();
  await page.getByRole('dialog', { name: 'SSH 연결 삭제', exact: true }).getByRole('button', { name: '삭제', exact: true }).click();
  await quickSshRow.waitFor({ state: 'detached' });

  await quickAddress('rdp://operator@127.0.0.1:3390');
  await quick.getByRole('button', { name: '원격 화면에서 열기', exact: true }).click();
  const rdp = page.getByRole('region', { name: '원격 화면 도구' });
  await rdp.getByRole('heading', { name: '원격 데스크톱 (RDP)', exact: true }).waitFor();
  assert.equal(await rdp.getByLabel('대상 호스트 또는 IP').inputValue(), '127.0.0.1');
  assert.equal(await rdp.getByLabel('포트').inputValue(), '3390');
  assert.equal(await rdp.getByLabel('사용자 이름 (선택)').inputValue(), 'operator');

  const tools = page.getByRole('navigation', { name: '작업 도구' });
  const databaseTool = tools.getByRole('button', { name: '데이터베이스', exact: true });
  const modelTool = tools.getByRole('button', { name: '모델', exact: true });
  const networkTool = tools.getByRole('button', { name: '네트워크', exact: true });
  await databaseTool.press('End');
  if (!(await modelTool.evaluate(button => button === document.activeElement))) {
    throw new Error('The last workspace tool did not receive keyboard focus.');
  }
  await page.keyboard.press('ArrowLeft');
  assert.equal(await networkTool.evaluate(button => button === document.activeElement), true);
  await page.keyboard.press('Enter');
  await page.getByRole('heading', { name: '로컬 포트', exact: true }).waitFor();
  if (await networkTool.getAttribute('aria-current') !== 'page') throw new Error('The active workspace tool was not announced.');
  await explorer.getByRole('button', { name: 'people', exact: true }).waitFor();
  await page.getByRole('button', { name: '탐색기 접기', exact: true }).click();
  await explorer.waitFor({ state: 'hidden' });
  await page.getByRole('button', { name: '탐색기 펼치기', exact: true }).click();
  const people = explorer.getByRole('button', { name: 'people', exact: true });
  await explorerSearch.fill(`${path.basename(database)} ＰＥＯＰＬＥ table`);
  await explorer.getByRole('status').getByText('연결 0개 · 객체 1개', { exact: true }).waitFor();
  await explorer.getByRole('button', { name: '테스트 DB DEV', exact: true }).waitFor();
  await people.click();
  if (await databaseTool.getAttribute('aria-current') !== 'page' || await people.getAttribute('aria-current') !== 'true') {
    throw new Error('Selecting an object in another tool did not activate its database workspace.');
  }
  assert.equal(await explorerSearch.inputValue(), `${path.basename(database)} ＰＥＯＰＬＥ table`);
  await explorerSearch.press('Escape');
  const pinPeople = explorer.getByRole('button', { name: 'people 개인 즐겨찾기', exact: true });
  await pinPeople.press('Enter');
  const pinnedPeople = explorer.getByRole('button', { name: '개인 즐겨찾기 people 열기', exact: true });
  await pinnedPeople.waitFor();
  assert.equal(await pinPeople.getAttribute('aria-pressed'), 'true');
  assert.equal(await pinPeople.evaluate(button => document.activeElement === button), true);
  const otherDatabase = path.join(path.dirname(database), 'explorer-catalog.sqlite');
  execFileSync(python, ['-c', 'import sqlite3,sys; db=sqlite3.connect(sys.argv[1]); db.execute("CREATE TABLE catalog_only (id INTEGER)"); db.commit(); db.close()', otherDatabase]);
  await chooseDatabase(page, 'SQLite');
  const newCatalog = page.getByRole('dialog', { name: 'SQLite 연결 추가', exact: true });
  await newCatalog.getByLabel('이름', { exact: true }).fill('다른 카탈로그');
  await newCatalog.getByLabel('SQLite 파일 경로').fill(otherDatabase);
  await newCatalog.getByRole('button', { name: '저장', exact: true }).click();
  const differentObject = explorer.getByRole('button', { name: 'catalog_only', exact: true });
  await differentObject.waitFor();
  await people.waitFor({ state: 'hidden' });
  const palette = page.getByRole('dialog', { name: '명령 팔레트', exact: true });
  const commandSearch = palette.getByRole('combobox', { name: '명령 검색', exact: true });
  await page.keyboard.press('Control+Shift+P');
  await commandSearch.fill('개인 즐겨찾기 people');
  await palette.getByRole('option', { name: /people.*테스트 DB.*즐겨찾기/ }).waitFor();
  await commandSearch.press('Enter');
  await explorer.locator('button.object-row[aria-current="true"]').getByText('people', { exact: true }).waitFor();
  await explorer.getByRole('button', { name: '다른 카탈로그 DEV', exact: true }).click();
  await differentObject.waitFor();
  await explorerSearch.fill('people');
  await explorer.getByRole('status').getByText('연결 0개 · 객체 0개 · 즐겨찾기 1개', { exact: true }).waitFor();
  await pinnedPeople.click();
  await explorer.locator('button.object-row[aria-current="true"]').getByText('people', { exact: true }).waitFor();
  await explorer.getByRole('button', { name: 'people 개인 즐겨찾기 해제', exact: true }).click();
  await pinnedPeople.waitFor({ state: 'detached' });
  assert.equal(await explorerSearch.evaluate(input => document.activeElement === input), true);
  await explorerSearch.press('Escape');
  await explorer.getByRole('button', { name: '다른 카탈로그 DEV', exact: true }).click();
  await differentObject.waitFor();
  await page.getByRole('button', { name: '연결 삭제', exact: true }).click();
  await page.getByRole('dialog', { name: '연결 삭제', exact: true }).getByRole('button', { name: '삭제', exact: true }).click();
  await explorer.getByRole('button', { name: '다른 카탈로그 DEV', exact: true }).waitFor({ state: 'detached' });
  await explorer.getByRole('button', { name: '테스트 DB DEV', exact: true }).click();
  await people.click();
  await page.getByText('100개 행', { exact: true }).waitFor();
  const paletteTrigger = page.getByRole('button', { name: '명령 팔레트', exact: true });
  await page.keyboard.press('Control+Shift+P');
  await commandSearch.waitFor();
  if (!(await commandSearch.evaluate(input => input === document.activeElement))) throw new Error('Command search did not receive focus.');
  await commandSearch.fill(database);
  await palette.getByText(/일치하는 명령이 없습니다/).waitFor();
  await commandSearch.fill('NETWORK');
  await palette.getByRole('option', { name: /네트워크/ }).waitFor();
  await commandSearch.dispatchEvent('keydown', { key: 'Enter', isComposing: true });
  await palette.waitFor({ state: 'visible' });
  await commandSearch.press('Enter');
  await page.getByRole('heading', { name: '로컬 포트', exact: true }).waitFor();
  await page.keyboard.press('Control+Shift+P');
  await commandSearch.fill('table ＰＥＯＰＬＥ');
  await palette.getByRole('option', { name: /people.*테이블/ }).waitFor();
  await commandSearch.press('Enter');
  await page.getByText('100개 행', { exact: true }).waitFor();
  await paletteTrigger.click();
  if ((await palette.getByRole('option', { selected: true }).textContent()).includes('people') === false) {
    throw new Error('The most recent command was not selected by default.');
  }
  await commandSearch.press('ArrowDown');
  await palette.getByRole('option', { name: /네트워크/, selected: true }).waitFor();
  await commandSearch.press('Escape');
  await palette.waitFor({ state: 'hidden' });
  if (!(await paletteTrigger.evaluate(button => button === document.activeElement))) throw new Error('Closing the palette did not restore focus.');
  const editorToggle = page.getByRole('button', { name: 'SQL 편집기', exact: true });
  const editor = page.getByLabel('SQL 쿼리');
  await editor.waitFor({ state: 'hidden' });
  await page.getByText('사용자 1', { exact: true }).waitFor();
  const layoutButton = page.getByRole('button', { name: '열 설정', exact: true });
  const layoutDialog = page.getByRole('dialog', { name: '열 설정', exact: true });
  const applyLayout = async () => {
    await layoutDialog.getByRole('button', { name: '적용', exact: true }).click();
    await layoutDialog.waitFor({ state: 'detached' });
  };
  const gridHeaders = page.locator('.database-results .table-wrap table').getByRole('columnheader');
  await layoutButton.click();
  await layoutDialog.getByLabel('id 표시', { exact: true }).uncheck();
  await layoutDialog.getByLabel('name 고정', { exact: true }).check();
  await layoutDialog.getByLabel('name 폭', { exact: true }).fill('48');
  await layoutDialog.getByRole('button', { name: '적용', exact: true }).click();
  await layoutDialog.getByRole('alert').getByText(/열 폭/).waitFor();
  await layoutDialog.getByLabel('name 폭', { exact: true }).fill('210');
  await layoutDialog.getByLabel('프로필 이름').fill('간단 보기');
  await layoutDialog.getByRole('button', { name: '프로필 저장', exact: true }).click();
  await applyLayout();
  assert.deepEqual(await gridHeaders.allTextContents(), ['#', 'name', 'note', '작업']);
  assert.ok(Math.abs((await gridHeaders.nth(1).boundingBox()).width - 210) < 2);
  await page.getByRole('button', { name: '1행 편집', exact: true }).click();
  const edit = page.getByRole('dialog', { name: 'SQLite 행 편집', exact: true });
  await edit.getByText('기본 키 · id = 1', { exact: true }).waitFor();
  await edit.getByRole('button', { name: '닫기', exact: true }).last().click();
  await edit.waitFor({ state: 'detached' });
  await page.reload();
  await page.getByLabel('프로젝트', { exact: true }).selectOption({ label: 'E2E 테스트' });
  await explorer.getByRole('button', { name: '테스트 DB DEV', exact: true }).click();
  await people.click();
  await page.getByText('사용자 1', { exact: true }).waitFor();
  assert.deepEqual(await gridHeaders.allTextContents(), ['#', 'name', 'note', '작업']);
  await layoutButton.click();
  await layoutDialog.getByLabel('보기 프로필').selectOption('간단 보기');
  assert.equal(await layoutDialog.getByLabel('name 폭', { exact: true }).inputValue(), '210');
  await layoutDialog.getByRole('button', { name: '기본 배치', exact: true }).click();
  await applyLayout();
  assert.deepEqual(await gridHeaders.allTextContents(), ['#', 'id', 'name', 'note', '작업']);
  mutateFixture('CREATE TABLE display_examples (id INTEGER PRIMARY KEY, exact_integer INTEGER, amount REAL, observed DATETIME, flag BOOLEAN, payload BLOB, document JSON)');
  mutateFixture(`INSERT INTO display_examples VALUES (1, 9007199254740993, 999.995, '2026-01-02T23:24:25.123+09:00', 1, X'00FF', '{"ready":true}')`);
  const refreshObjects = explorer.getByRole('button', { name: '객체 새로고침', exact: true });
  await refreshObjects.click();
  const displayObject = explorer.getByRole('button', { name: 'display_examples', exact: true });
  await displayObject.click();
  const gridTable = page.locator('.database-results .table-wrap table');
  await gridTable.getByText('9007199254740993', { exact: true }).waitFor();
  await layoutButton.click();
  await layoutDialog.getByLabel('타입별 색상', { exact: true }).check();
  await layoutDialog.getByLabel('exact_integer 표시 형식', { exact: true }).selectOption('number');
  await layoutDialog.getByLabel('amount 표시 형식', { exact: true }).selectOption('number');
  await layoutDialog.getByLabel('amount 소수 자릿수', { exact: true }).fill('21');
  await layoutDialog.getByRole('button', { name: '적용', exact: true }).click();
  await layoutDialog.getByRole('alert').getByText(/소수 자릿수/).waitFor();
  await layoutDialog.getByLabel('amount 소수 자릿수', { exact: true }).fill('2');
  await layoutDialog.getByLabel('observed 표시 형식', { exact: true }).selectOption('date');
  await layoutDialog.getByLabel('observed 날짜 형식', { exact: true }).selectOption('day_first');
  await layoutDialog.getByLabel('프로필 이름').fill('표시 형식 보관');
  await layoutDialog.getByRole('button', { name: '프로필 저장', exact: true }).click();
  await applyLayout();
  const numberCell = gridTable.getByRole('cell', { name: '9,007,199,254,740,993', exact: true });
  const dateCell = gridTable.getByRole('cell', { name: '02/01/2026T23:24:25.123+09:00', exact: true });
  await numberCell.waitFor();
  await gridTable.getByText('1,000.00', { exact: true }).waitFor();
  assert.equal(await numberCell.getAttribute('title'), '원본 9007199254740993');
  assert.equal(await dateCell.getAttribute('data-grid-value-type'), 'date');
  assert.notEqual(await numberCell.evaluate(element => getComputedStyle(element).color), await dateCell.evaluate(element => getComputedStyle(element).color));
  assert.equal(await gridTable.locator('td[data-grid-value-type="boolean"]').count(), 1);
  assert.equal(await gridTable.locator('td[data-grid-value-type="binary"]').count(), 1);
  assert.equal(await gridTable.locator('td[data-grid-value-type="structured"]').count(), 1);
  await page.getByRole('button', { name: '1행 편집', exact: true }).click();
  await edit.getByLabel('변경할 열').selectOption('exact_integer');
  assert.equal(await edit.getByLabel('변경할 값').inputValue(), '9007199254740993');
  await edit.getByRole('button', { name: '닫기', exact: true }).last().click();
  await edit.waitFor({ state: 'detached' });
  const originalCsv = path.join(path.dirname(database), 'display-original.csv');
  await page.getByRole('button', { name: '결과 내보내기', exact: true }).click();
  const displayExport = page.getByRole('dialog', { name: '결과 내보내기', exact: true });
  await displayExport.getByLabel('새 CSV 파일 경로').fill(originalCsv);
  await displayExport.getByRole('button', { name: 'CSV 저장', exact: true }).click();
  await displayExport.waitFor({ state: 'detached' });
  assert.match(fs.readFileSync(originalCsv, 'utf8'), /9007199254740993,999\.995,"2026-01-02T23:24:25\.123\+09:00"/);
  const selectGridRows = page.getByRole('button', { name: '행 선택', exact: true });
  const copyGridRows = page.getByRole('button', { name: '선택한 행 복사', exact: true });
  await page.evaluate(() => {
    Object.defineProperty(navigator.clipboard, 'writeText', { configurable: true, value: async text => {
      window.stackPortGridCopied = text;
    } });
  });
  await selectGridRows.click();
  await gridTable.getByLabel('이 페이지의 행 모두 선택', { exact: true }).check();
  await copyGridRows.click();
  await page.getByRole('alert').getByText(/1행.*payload/).waitFor();
  assert.equal(await page.evaluate(() => window.stackPortGridCopied), undefined);
  await layoutButton.click();
  await layoutDialog.getByLabel('payload 표시', { exact: true }).uncheck();
  await applyLayout();
  await gridTable.getByLabel('1행 선택', { exact: true }).check();
  await copyGridRows.click();
  await page.getByRole('status').getByText('행 1개 복사 완료', { exact: true }).waitFor();
  const [copyHeader, copyRow] = (await page.evaluate(() => window.stackPortGridCopied)).split('\n');
  assert.deepEqual(copyHeader.split('\t'), ['id', 'exact_integer', 'amount', 'observed', 'flag', 'document']);
  assert.deepEqual(copyRow.split('\t').slice(0, 4), ['1', '9007199254740993', '999.995', '2026-01-02T23:24:25.123+09:00']);
  await selectGridRows.click();
  await people.click();
  await page.getByText('사용자 1', { exact: true }).waitFor();
  assert.equal(await gridTable.locator('td[data-grid-value-type]').count(), 0);
  await displayObject.click();
  await numberCell.waitFor();
  await layoutButton.click();
  await layoutDialog.getByLabel('보기 프로필').selectOption('표시 형식 보관');
  assert.equal(await layoutDialog.getByLabel('타입별 색상').isChecked(), true);
  assert.equal(await layoutDialog.getByLabel('amount 소수 자릿수').inputValue(), '2');
  await layoutDialog.getByRole('button', { name: '취소', exact: true }).click();
  await layoutDialog.waitFor({ state: 'detached' });
  mutateFixture(`CREATE TABLE row_actions (id INTEGER PRIMARY KEY AUTOINCREMENT, label TEXT NOT NULL UNIQUE ON CONFLICT REPLACE,
    empty_text TEXT DEFAULT 'default text', optional TEXT DEFAULT 'default optional', amount INTEGER DEFAULT 7,
    created TEXT DEFAULT (date('2026-01-02')))`);
  await refreshObjects.click();
  const rowActions = explorer.getByRole('button', { name: 'row_actions', exact: true });
  await rowActions.click();
  await page.getByRole('button', { name: '행 추가', exact: true }).click();
  const rowInsert = page.getByRole('dialog', { name: 'SQLite 행 추가', exact: true });
  await rowInsert.getByLabel('label 값', { exact: true }).fill('새 행');
  await rowInsert.getByLabel('empty_text 값 형식', { exact: true }).selectOption('text');
  await rowInsert.getByLabel('optional 값 형식', { exact: true }).selectOption('null');
  await rowInsert.getByLabel('amount 값 형식', { exact: true }).selectOption('integer');
  await rowInsert.getByLabel('amount 값', { exact: true }).fill('0');
  await rowInsert.getByRole('button', { name: '행 추가 미리보기', exact: true }).click();
  const insertPreview = rowInsert.getByRole('region', { name: '추가할 행', exact: true });
  await insertPreview.getByText('빈 문자열', { exact: true }).waitFor();
  await insertPreview.getByText('NULL', { exact: true }).waitFor();
  await insertPreview.getByText('0', { exact: true }).waitFor();
  await insertPreview.getByText('자동 기본 키', { exact: true }).waitFor();
  await insertPreview.getByText(/DB 기본값.*2026-01-02/).waitFor();
  assert.equal(scalar('SELECT count(*) FROM row_actions'), '0');
  await rowInsert.getByRole('button', { name: '행 추가 적용', exact: true }).click();
  await page.getByRole('status').getByText('행 1개 추가 완료', { exact: true }).waitFor();
  await gridTable.getByText('새 행', { exact: true }).waitFor();
  await page.getByText('저장된 행 보기', { exact: true }).click();
  await page.locator('.sqlite-row-report').getByText('2026-01-02', { exact: true }).waitFor();
  assert.equal(scalar("SELECT id || '|' || length(empty_text) || '|' || (optional IS NULL) || '|' || amount || '|' || created FROM row_actions"),
    '1|0|1|0|2026-01-02');

  const deleteRow = gridTable.getByRole('button', { name: '1행 삭제', exact: true });
  const rowDelete = page.getByRole('dialog', { name: 'SQLite 행 삭제', exact: true });
  await deleteRow.click();
  await rowDelete.getByText('새 행', { exact: true }).waitFor();
  await rowDelete.getByRole('button', { name: '취소', exact: true }).click();
  await rowDelete.waitFor({ state: 'detached' });
  assert.equal(scalar('SELECT count(*) FROM row_actions'), '1');
  await deleteRow.click();
  await rowDelete.getByText('새 행', { exact: true }).waitFor();
  mutateFixture("UPDATE row_actions SET label = '다른 연결에서 변경'");
  const deleteApply = rowDelete.getByRole('button', { name: '행 삭제 적용', exact: true });
  await deleteApply.click();
  await rowDelete.getByRole('alert').getByText(/미리보기 이후 행이 변경/).waitFor();
  assert.equal(scalar('SELECT label FROM row_actions'), '다른 연결에서 변경');
  await rowDelete.getByRole('button', { name: '취소', exact: true }).click();
  await rowDelete.waitFor({ state: 'detached' });
  await deleteRow.click();
  await rowDelete.getByText('다른 연결에서 변경', { exact: true }).waitFor();
  await deleteApply.click();
  await page.getByRole('status').getByText('행 1개 삭제 완료', { exact: true }).waitFor();
  await page.getByText('조회된 행이 없습니다.', { exact: true }).waitFor();
  assert.equal(scalar('SELECT count(*) FROM row_actions'), '0');

  const pasteRows = page.getByRole('button', { name: '행 붙여넣기', exact: true });
  const pasteDialog = page.getByRole('dialog', { name: 'SQLite 행 붙여넣기', exact: true });
  const pasteText = pasteDialog.getByLabel('붙여넣을 범위', { exact: true });
  const mapPaste = pasteDialog.getByRole('button', { name: '열 매핑', exact: true });
  const previewPaste = pasteDialog.getByRole('button', { name: '붙여넣기 미리보기', exact: true });
  const applyPaste = pasteDialog.getByRole('button', { name: '붙여넣기 적용', exact: true });
  await pasteRows.click();
  await pasteText.fill('이름\tempty_text\toptional\tamount\r\n"탭\t포함"\t\t\t9007199254740993\r\n다음 행\t\t\t0\r\n');
  await pasteDialog.getByLabel('첫 행에 열 이름이 있음').check();
  await mapPaste.click();
  await pasteDialog.getByLabel('원본 열 1 대상', { exact: true }).selectOption('column:label');
  await pasteDialog.getByLabel('원본 열 3 빈 셀', { exact: true }).selectOption('null');
  await page.keyboard.press('Escape');
  await pasteDialog.getByText('적용하지 않은 붙여넣기가 있습니다.', { exact: true }).waitFor();
  await pasteDialog.getByRole('button', { name: '계속 편집', exact: true }).click();
  await previewPaste.click();
  const pasteTable = pasteDialog.getByRole('table', { name: '붙여넣기 미리보기', exact: true });
  await pasteTable.getByText('9007199254740993', { exact: true }).waitFor();
  await pasteTable.getByText('(빈 문자열)', { exact: true }).first().waitFor();
  await pasteTable.getByText('NULL', { exact: true }).first().waitFor();
  assert.equal(scalar('SELECT count(*) FROM row_actions'), '0');
  await applyPaste.click();
  await pasteDialog.waitFor({ state: 'detached' });
  await page.getByRole('status').getByText('행 2개 붙여넣기 완료', { exact: true }).waitFor();
  await gridTable.getByText('다음 행', { exact: true }).waitFor();
  assert.equal(scalar("SELECT label || '|' || length(empty_text) || '|' || (optional IS NULL) || '|' || amount || '|' || created FROM row_actions ORDER BY id LIMIT 1"),
    '탭\t포함|0|1|9007199254740993|2026-01-02');
  await selectGridRows.click();
  await gridTable.getByLabel('2행 선택', { exact: true }).check();
  await gridTable.getByLabel('1행 선택', { exact: true }).check();
  await copyGridRows.click();
  await page.getByRole('status').getByText('행 2개 복사 완료', { exact: true }).waitFor();
  const copiedRows = await page.evaluate(() => window.stackPortGridCopied);
  assert.match(copiedRows, /^id\tlabel\tempty_text\toptional\tamount\tcreated\n\d+\t"탭\t포함"\t""\t\\N\t9007199254740993\t2026-01-02\n\d+\t다음 행\t""\t\\N\t0/);
  await selectGridRows.click();
  await page.evaluate(() => { delete navigator.clipboard.writeText; delete window.stackPortGridCopied; });
  await pasteRows.click();
  await pasteText.fill(copiedRows);
  await pasteDialog.getByLabel('첫 행에 열 이름이 있음', { exact: true }).check();
  await pasteDialog.getByLabel('StackPort의 NULL과 빈 문자열 복원', { exact: true }).check();
  await mapPaste.click();
  await pasteDialog.getByLabel('원본 열 1 대상', { exact: true }).selectOption('');
  await pasteDialog.getByLabel('원본 열 3 빈 셀', { exact: true }).selectOption('default');
  await previewPaste.click();
  await pasteTable.getByText('(빈 문자열)', { exact: true }).first().waitFor();
  await pasteTable.getByText('NULL', { exact: true }).first().waitFor();
  await pasteDialog.getByRole('button', { name: '닫기', exact: true }).last().click();
  await pasteDialog.getByRole('button', { name: '변경 버리기', exact: true }).click();
  await pasteDialog.waitFor({ state: 'detached' });
  await pasteRows.click();
  await pasteText.fill('롤백할 행\n다음 행');
  await mapPaste.click();
  await previewPaste.click();
  await pasteTable.getByText('롤백할 행', { exact: true }).waitFor();
  await applyPaste.click();
  await pasteDialog.getByRole('alert').getByText(/2행.*전체를 롤백/).waitFor();
  assert.equal(scalar('SELECT count(*) FROM row_actions'), '2');
  assert.equal(scalar("SELECT count(*) FROM row_actions WHERE label='롤백할 행'"), '0');
  await pasteDialog.getByRole('button', { name: '닫기', exact: true }).last().click();
  await pasteDialog.getByRole('button', { name: '변경 버리기', exact: true }).click();
  await pasteDialog.waitFor({ state: 'detached' });

  mutateFixture('CREATE TABLE imported_records (id INTEGER PRIMARY KEY, code TEXT NOT NULL UNIQUE, note TEXT, amount INTEGER)');
  await refreshObjects.click();
  await explorer.getByRole('button', { name: 'imported_records', exact: true }).click();
  const fileImport = page.getByRole('button', { name: '파일 가져오기', exact: true });
  const importDialog = page.getByRole('dialog', { name: 'SQLite 파일 가져오기', exact: true });
  const importFile = path.join(path.dirname(database), 'sqlite-import-utf16.csv');
  const importRecords = [
    'code;note;amount',
    '파일 1;\\N;9007199254740993',
    '파일 2;"";0',
    '파일 3;"\\N";42',
    '파일 4;"한 줄;포함\r\n다음 ""줄""";-2',
    ...Array.from({ length: 116 }, (_, index) => '파일 ' + (index + 5) + ';일반;' + index),
  ];
  fs.writeFileSync(importFile, '\uFEFF' + importRecords.join('\r\n'), 'utf16le');
  await fileImport.click();
  const importPicker = importDialog.getByLabel('가져올 파일');
  await importPicker.setInputFiles(importFile);
  await importDialog.getByLabel('StackPort의 NULL과 빈 문자열 복원').check();
  const importMapping = importDialog.getByRole('button', { name: '열 매핑', exact: true });
  await importMapping.click();
  await importDialog.getByText('sqlite-import-utf16.csv · UTF-16 LE · 세미콜론', { exact: true }).waitFor();
  await importDialog.getByText('원본 형식 · 정수', { exact: true }).waitFor();
  await importDialog.getByRole('button', { name: '파일 설정 수정', exact: true }).click();
  assert.equal(await importPicker.evaluate(input => input.files[0].name), 'sqlite-import-utf16.csv');
  await importMapping.click();
  await importDialog.getByRole('button', { name: '가져오기 미리보기', exact: true }).click();
  const importedPreview = importDialog.getByRole('table', { name: '가져오기 미리보기', exact: true });
  await importedPreview.getByText('9007199254740993', { exact: true }).waitFor();
  assert.equal(await importedPreview.getByRole('row').count(), 26);
  await importDialog.getByText(/120개 행을 새로 추가/).waitFor();
  await importedPreview.getByText('(빈 문자열)', { exact: true }).waitFor();
  assert.equal(scalar('SELECT count(*) FROM imported_records'), '0');
  await importDialog.getByRole('button', { name: '가져오기 적용', exact: true }).click();
  await importDialog.waitFor({ state: 'detached' });
  await page.getByRole('status').getByText('행 120개 가져오기 완료', { exact: true }).waitFor();
  assert.equal(scalar('SELECT count(*) FROM imported_records'), '120');
  assert.equal(scalar("SELECT (note IS NULL) || '|' || amount FROM imported_records WHERE code='파일 1'"), '1|9007199254740993');
  assert.equal(scalar("SELECT length(note) FROM imported_records WHERE code='파일 2'"), '0');
  assert.equal(scalar("SELECT note FROM imported_records WHERE code='파일 3'"), '\\N');
  assert.equal(scalar("SELECT replace(note, char(13) || char(10), '|') FROM imported_records WHERE code='파일 4'"), '한 줄;포함|다음 "줄"');

  mutateFixture('CREATE TABLE json_destination (id INTEGER PRIMARY KEY, exact_integer INTEGER, amount REAL, observed DATETIME, flag BOOLEAN, payload BLOB, document JSON)');
  await refreshObjects.click();
  await displayObject.click();
  await gridTable.getByText('9,007,199,254,740,993', { exact: true }).waitFor();
  const jsonRoundTrip = path.join(path.dirname(database), 'sqlite-roundtrip.json');
  await page.getByRole('button', { name: '결과 내보내기', exact: true }).click();
  const sqliteJsonExport = page.getByRole('dialog', { name: '결과 내보내기', exact: true });
  await sqliteJsonExport.getByLabel('파일 형식').selectOption('JSON');
  await sqliteJsonExport.getByLabel('새 JSON 파일 경로').fill(jsonRoundTrip);
  await sqliteJsonExport.getByRole('button', { name: 'JSON 저장', exact: true }).click();
  await sqliteJsonExport.waitFor({ state: 'detached' });
  assert.equal(JSON.parse(fs.readFileSync(jsonRoundTrip, 'utf8')).format, 'stackport.sqlite-results');
  await explorer.getByRole('button', { name: 'json_destination', exact: true }).click();
  await fileImport.click();
  await importPicker.setInputFiles(jsonRoundTrip);
  await importMapping.click();
  await importDialog.getByText('sqlite-roundtrip.json · UTF-8 · StackPort SQLite JSON', { exact: true }).waitFor();
  assert.equal(await importDialog.getByLabel('원본 열 2 입력 형식', { exact: true }).inputValue(), 'source');
  await importDialog.getByRole('button', { name: '가져오기 미리보기', exact: true }).click();
  await importedPreview.getByText('\\x00ff', { exact: true }).waitFor();
  assert.equal(scalar('SELECT count(*) FROM json_destination'), '0');
  await importDialog.getByRole('button', { name: '가져오기 적용', exact: true }).click();
  await importDialog.waitFor({ state: 'detached' });
  await page.getByRole('status').getByText('행 1개 가져오기 완료', { exact: true }).waitFor();
  assert.equal(scalar('SELECT exact_integer || \'|\' || typeof(amount) || \'|\' || hex(payload) FROM json_destination'), '9007199254740993|real|00FF');
  assert.equal(scalar('SELECT document FROM json_destination'), '{"ready":true}');

  mutateFixture("CREATE TABLE xml_destination (id INTEGER PRIMARY KEY, code TEXT NOT NULL UNIQUE, amount INTEGER NOT NULL, note TEXT DEFAULT '기본값', markup TEXT)");
  await refreshObjects.click();
  await explorer.getByRole('button', { name: 'xml_destination', exact: true }).click();
  await fileImport.click();
  const readXmlPaths = importDialog.getByRole('button', { name: '레코드 경로 읽기', exact: true });
  await importPicker.setInputFiles({
    name: 'blocked.xml', mimeType: 'application/xml',
    buffer: Buffer.from('<!DOCTYPE feed SYSTEM "https://example.invalid/test"><feed/>'),
  });
  await readXmlPaths.click();
  await importDialog.getByRole('alert').getByText(/DTD/).waitFor();
  assert.equal(scalar('SELECT count(*) FROM xml_destination'), '0');
  await importPicker.setInputFiles({
    name: 'sqlite-import.xml', mimeType: 'application/xml',
    buffer: Buffer.from('\uFEFF<?xml version="1.0" encoding="UTF-16"?>' +
      '<feed xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xmlns:a="urn:test" xmlns:b="urn:test">' +
      '<metadata>사용하지 않음</metadata><records>' +
      '<a:entry code="XML &amp; 1"><a:amount>9007199254740993</a:amount><note xsi:nil="1"/><markup><a:value><![CDATA[한글 & <그대로>]]></a:value></markup></a:entry>' +
      '<b:entry code="XML 2"><b:amount>0</b:amount><note/></b:entry>' +
      '<a:entry code="XML 3"><a:amount>-1</a:amount></a:entry></records></feed>', 'utf16le'),
  });
  await readXmlPaths.click();
  const xmlPath = importDialog.getByLabel('XML 레코드 경로');
  const selectedPath = await xmlPath.inputValue();
  await xmlPath.selectOption({ label: '/feed/records · 1행' });
  await importMapping.click();
  await importDialog.getByRole('alert').getByText(/b:entry 요소가 반복됩니다/).waitFor();
  await xmlPath.selectOption(selectedPath);
  await importMapping.click();
  await importDialog.getByText('sqlite-import.xml · UTF-16 LE · XML · /feed/records/a:entry {urn:test}', { exact: true }).waitFor();
  assert.equal(await importDialog.getByLabel('원본 열 1 대상', { exact: true }).inputValue(), 'column:code');
  assert.equal(await importDialog.getByLabel('원본 열 2 입력 형식', { exact: true }).inputValue(), 'integer');
  await importDialog.getByRole('button', { name: '가져오기 미리보기', exact: true }).click();
  await importedPreview.getByText('9007199254740993', { exact: true }).waitFor();
  await importedPreview.getByText('(빈 문자열)', { exact: true }).waitFor();
  await importedPreview.getByText('DB 기본값', { exact: true }).waitFor();
  assert.equal(scalar('SELECT count(*) FROM xml_destination'), '0');
  await importDialog.getByRole('button', { name: '가져오기 적용', exact: true }).click();
  await importDialog.waitFor({ state: 'detached' });
  await page.getByRole('status').getByText('행 3개 가져오기 완료', { exact: true }).waitFor();
  assert.equal(scalar("SELECT amount || '|' || (note IS NULL) FROM xml_destination WHERE code='XML & 1'"), '9007199254740993|1');
  assert.match(scalar("SELECT markup FROM xml_destination WHERE code='XML & 1'"), /xmlns:a="urn:test".*<!\[CDATA\[한글 & <그대로>\]\]>/);
  assert.equal(scalar("SELECT length(note) FROM xml_destination WHERE code='XML 2'"), '0');
  assert.equal(scalar("SELECT note FROM xml_destination WHERE code='XML 3'"), '기본값');

  mutateFixture(`CREATE TABLE multi_edit (id INTEGER PRIMARY KEY, label TEXT NOT NULL, amount INTEGER NOT NULL,
    CHECK ((label='원래' AND amount=3) OR (label='함께' AND amount=8)))`);
  mutateFixture("INSERT INTO multi_edit VALUES (1, '원래', 3)");
  await refreshObjects.click();
  await explorer.getByRole('button', { name: 'multi_edit', exact: true }).click();
  await gridTable.getByText('원래', { exact: true }).waitFor();
  const rowEdit = gridTable.getByRole('button', { name: '1행 편집', exact: true });
  const chooseEditColumn = edit.getByLabel('변경할 열');
  const editValue = edit.getByLabel('변경할 값');
  const editPreview = edit.getByRole('button', { name: '변경 미리보기', exact: true });
  const editApply = edit.getByRole('button', { name: '변경 적용', exact: true });
  await rowEdit.click();
  await chooseEditColumn.selectOption('label');
  await editValue.fill('함께');
  await chooseEditColumn.selectOption('amount');
  await editValue.fill('8');
  const stagedColumns = edit.getByRole('group', { name: '변경된 열 2개', exact: true });
  await stagedColumns.getByRole('button', { name: 'label', exact: true }).click();
  assert.equal(await editValue.inputValue(), '함께');
  assert.equal(await page.evaluate(() => {
    const probe = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(probe);
    return probe.defaultPrevented;
  }), true);
  await page.keyboard.press('Escape');
  await edit.getByRole('alert').getByText('적용하지 않은 변경이 있습니다.').waitFor();
  await edit.getByRole('button', { name: '계속 편집', exact: true }).click();
  await editPreview.click();
  const labelComparison = edit.getByRole('region', { name: 'label 변경 비교', exact: true });
  await labelComparison.getByText('원래', { exact: true }).waitFor();
  await labelComparison.getByText('함께', { exact: true }).waitFor();
  const amountComparison = edit.getByRole('region', { name: 'amount 변경 비교', exact: true });
  await amountComparison.getByText('3', { exact: true }).waitFor();
  await amountComparison.getByText('8', { exact: true }).waitFor();
  assert.equal(scalar("SELECT label || '|' || amount FROM multi_edit"), '원래|3');
  await edit.getByRole('button', { name: '다시 편집', exact: true }).click();
  assert.equal(await editValue.inputValue(), '함께');
  await editPreview.click();
  await editApply.click();
  await page.getByText('2개 셀 변경 완료 · 저장 값 검증됨', { exact: true }).waitFor();
  await gridTable.getByText('함께', { exact: true }).waitFor();
  await page.getByText('저장된 값 보기', { exact: true }).click();
  await page.locator('.sqlite-edit-report').getByText('8', { exact: true }).waitFor();
  assert.equal(scalar("SELECT label || '|' || amount FROM multi_edit"), '함께|8');

  await rowEdit.click();
  await chooseEditColumn.selectOption('label');
  await editValue.fill('미허용');
  await chooseEditColumn.selectOption('amount');
  await editValue.fill('7');
  await editPreview.click();
  await edit.getByText('변경 미리보기 · 1행 / 2열', { exact: true }).waitFor();
  await editApply.click();
  await edit.getByRole('alert').getByText(/CHECK|제약조건/).waitFor();
  assert.equal(scalar("SELECT label || '|' || amount FROM multi_edit"), '함께|8');
  await edit.getByRole('button', { name: '닫기', exact: true }).last().click();
  await edit.getByRole('button', { name: '변경 버리기', exact: true }).click();
  await edit.waitFor({ state: 'detached' });
  mutateFixture("CREATE TABLE bulk_edit (id INTEGER PRIMARY KEY, label TEXT, amount INTEGER NOT NULL CHECK(amount >= 0))");
  mutateFixture("INSERT INTO bulk_edit VALUES (1, '이전 값 A', 3), (2, '이전 값 B', 8)");
  await refreshObjects.click();
  await explorer.getByRole('button', { name: 'bulk_edit', exact: true }).click();
  await gridTable.getByText('이전 값 A', { exact: true }).waitFor();
  await selectGridRows.click();
  const allGridRows = gridTable.getByLabel('이 페이지의 행 모두 선택', { exact: true });
  const editSelected = page.getByRole('button', { name: '선택한 행 편집', exact: true });
  assert.equal(await editSelected.isDisabled(), true);
  await allGridRows.check();
  await editSelected.click();
  const bulkEdit = page.getByRole('dialog', { name: 'SQLite 여러 행 편집', exact: true });
  const bulkColumn = bulkEdit.getByLabel('변경할 열');
  const bulkValue = bulkEdit.getByLabel('변경할 값');
  const fillColumn = bulkEdit.getByRole('button', { name: '선택한 모든 행의 이 열에 입력', exact: true });
  const previewBulk = bulkEdit.getByRole('button', { name: '변경 미리보기', exact: true });
  const applyBulk = bulkEdit.getByRole('button', { name: '변경 적용', exact: true });
  await bulkColumn.selectOption('label');
  await bulkValue.fill('같은 값');
  await fillColumn.click();
  await bulkEdit.getByLabel('편집할 행').selectOption('1');
  assert.equal(await bulkValue.inputValue(), '같은 값');
  await bulkColumn.selectOption('amount');
  await bulkValue.fill('12');
  await previewBulk.click();
  await bulkEdit.getByText('변경 미리보기 · 2행 / 3셀', { exact: true }).waitFor();
  await bulkEdit.getByRole('region', { name: '1행 label 변경 비교', exact: true }).getByText('이전 값 A', { exact: true }).waitFor();
  await bulkEdit.getByRole('region', { name: '2행 amount 변경 비교', exact: true }).getByText('12', { exact: true }).waitFor();
  assert.equal(scalar("SELECT count(*) FROM bulk_edit WHERE label='같은 값'"), '0');
  await applyBulk.click();
  await page.getByText('행 2개 · 3개 셀 변경 완료 · 저장 값 검증됨', { exact: true }).waitFor();
  await gridTable.getByText('같은 값', { exact: true }).first().waitFor();
  assert.equal(scalar("SELECT count(*) FROM bulk_edit WHERE label='같은 값'"), '2');
  assert.equal(scalar('SELECT amount FROM bulk_edit WHERE id=2'), '12');
  await allGridRows.check();
  await editSelected.click();
  await bulkColumn.selectOption('label');
  await bulkValue.fill('롤백 대상');
  await fillColumn.click();
  await previewBulk.click();
  await bulkEdit.getByText('변경 미리보기 · 2행 / 2셀', { exact: true }).waitFor();
  mutateFixture('UPDATE bulk_edit SET amount=13 WHERE id=2');
  await applyBulk.click();
  await bulkEdit.getByRole('alert').getByText(/2번째 행.*전체 변경을 롤백/).waitFor();
  assert.equal(scalar("SELECT count(*) FROM bulk_edit WHERE label='같은 값'"), '2');
  assert.equal(scalar('SELECT amount FROM bulk_edit WHERE id=2'), '13');
  await bulkEdit.getByRole('button', { name: '닫기', exact: true }).last().click();
  await bulkEdit.getByRole('button', { name: '변경 버리기', exact: true }).click();
  await bulkEdit.waitFor({ state: 'detached' });
  await selectGridRows.click();
  mutateFixture('CREATE TABLE text_keys (id TEXT PRIMARY KEY, label TEXT)');
  mutateFixture("INSERT INTO text_keys VALUES ('�', '정상 키'), (CAST(X'FF' AS TEXT), '손실된 키')");
  await refreshObjects.click();
  await explorer.getByRole('button', { name: 'text_keys', exact: true }).click();
  const exactKeyRow = gridTable.getByRole('row').filter({ hasText: '정상 키' });
  const lossyKeyRow = gridTable.getByRole('row').filter({ hasText: '손실된 키' });
  await exactKeyRow.getByRole('button', { name: /행 편집$/ }).waitFor();
  await exactKeyRow.getByRole('button', { name: /행 삭제$/ }).waitFor();
  await lossyKeyRow.getByText('지원 안 됨', { exact: true }).waitFor();
  assert.equal(await lossyKeyRow.getByRole('button', { name: /행 편집$|행 삭제$/ }).count(), 0);
  await exactKeyRow.getByRole('button', { name: /행 편집$/ }).click();
  await editValue.fill('정상 키 수정');
  await editPreview.click();
  await editApply.click();
  await gridTable.getByText('정상 키 수정', { exact: true }).waitFor();
  assert.equal(scalar("SELECT label FROM text_keys WHERE hex(id)='FF'"), '손실된 키');
  assert.equal(scalar("SELECT label FROM text_keys WHERE hex(id)='EFBFBD'"), '정상 키 수정');
  mutateFixture('DROP TABLE text_keys');
  mutateFixture('DROP TABLE bulk_edit');
  mutateFixture('DROP TABLE multi_edit');
  mutateFixture('DROP TABLE imported_records');
  mutateFixture('DROP TABLE json_destination');
  mutateFixture('DROP TABLE xml_destination');
  mutateFixture('DROP TABLE row_actions');
  mutateFixture('DROP TABLE display_examples');
  await refreshObjects.click();
  await displayObject.waitFor({ state: 'detached' });
  await people.click();
  await page.getByText('사용자 1', { exact: true }).waitFor();
  await page.locator('details.schema-card summary').click();
  const columns = page.getByRole('table', { name: 'people 열 구조' });
  await columns.getByRole('cell', { name: 'PK 1' }).waitFor();
  await columns.getByRole('cell', { name: 'INTEGER' }).waitFor();
  await page.getByRole('button', { name: '다음 페이지' }).click();
  await page.getByText('사용자 101', { exact: true }).waitFor();
  await page.getByRole('button', { name: '다음 페이지' }).click();
  await page.getByText('5개 행', { exact: true }).waitFor();

  await page.getByText('필터 및 정렬', { exact: true }).click();
  await page.getByRole('button', { name: '조건 추가' }).click();
  await page.getByLabel('필터 1 열').selectOption('note');
  await page.getByLabel('필터 1 연산자').selectOption('is_null');
  await page.getByRole('button', { name: '조건 추가' }).click();
  await page.getByLabel('필터 2 연산자').selectOption('ge');
  await page.getByLabel('필터 2 값 형식').selectOption('integer');
  await page.getByLabel('필터 2 값', { exact: true }).fill('90');
  await page.getByLabel('일치 조건').selectOption('any');
  await page.getByRole('button', { name: '정렬 열 추가' }).click();
  await page.getByLabel('정렬 1 열').selectOption('note');
  await page.getByLabel('정렬 1 NULL 순서').selectOption('first');
  await page.getByRole('button', { name: '정렬 열 추가' }).click();
  await page.getByLabel('정렬 2 방향').selectOption('desc');
  await page.getByRole('button', { name: '정렬 2 위로' }).click();
  if (await page.getByLabel('정렬 1 열').inputValue() !== 'id') throw new Error('Reordering sort columns did not change their priority.');
  await page.getByRole('button', { name: '정렬 1 아래로' }).click();
  await page.getByRole('button', { name: '적용', exact: true }).click();
  const resultRows = page.locator('.results-card tbody tr');
  await resultRows.first().getByText('사용자 205', { exact: true }).waitFor();
  const savedConditions = page.getByRole('dialog', { name: '저장된 조회 조건', exact: true });
  const savedButton = page.getByRole('button', { name: '저장된 조건', exact: true });
  const savedSelect = savedConditions.getByLabel('조회 조건');
  await savedButton.click();
  await savedConditions.getByText('저장된 조건이 없습니다.').waitFor();
  await savedConditions.getByLabel('새 조건 이름').fill('검토할 행');
  await savedConditions.getByRole('button', { name: '조건 저장', exact: true }).click();
  await savedConditions.getByText('조회 조건을 저장했습니다.').waitFor();
  await savedConditions.getByRole('button', { name: '닫기', exact: true }).click();
  await savedConditions.waitFor({ state: 'detached' });
  await page.getByText('people · 조회 SQL · 필터 2개 · 정렬 2개', { exact: true }).click();
  const generatedSql = page.locator('.table-query-sql pre');
  await generatedSql.getByText(/WHERE sp_source\."note" IS NULL OR sp_source\."id" >= \?/).waitFor();
  // Editing the form without applying it must not change the next page.
  await page.getByLabel('필터 2 값', { exact: true }).fill('205');
  await page.getByRole('button', { name: '다음 페이지' }).click();
  await resultRows.first().getByText('사용자 5', { exact: true }).waitFor();
  await resultRows.nth(3).getByText('사용자 204', { exact: true }).waitFor();
  await page.getByText('61개 행', { exact: true }).waitFor();
  const filteredCsv = path.join(path.dirname(database), 'filtered-results.csv');
  await page.getByRole('button', { name: '결과 내보내기' }).click();
  const exportDialog = page.getByRole('dialog', { name: '결과 내보내기' });
  await exportDialog.getByLabel('새 CSV 파일 경로').fill(filteredCsv);
  await exportDialog.getByRole('button', { name: 'CSV 저장' }).click();
  await page.getByRole('status').getByText('CSV 내보내기 완료').waitFor();
  const csvLines = fs.readFileSync(filteredCsv, 'utf8').trimEnd().split('\r\n');
  if (csvLines.length !== 162 || csvLines[1] !== '205,"사용자 205",\\N' || csvLines.at(-1) !== '90,"사용자 90","테스트"') {
    throw new Error('CSV did not export all applied rows in the expected order.');
  }
  await page.getByRole('button', { name: '101행 편집', exact: true }).click();
  await page.getByLabel('변경할 열').selectOption('name');
  await page.getByLabel('변경할 값').fill('필터에서 수정');
  await page.getByRole('button', { name: '변경 미리보기' }).click();
  await page.getByRole('button', { name: '변경 적용' }).click();
  await resultRows.first().getByText('필터에서 수정', { exact: true }).waitFor();
  if (scalar('SELECT name FROM people WHERE id=5') !== '필터에서 수정') throw new Error('Filtered grid edited a different row.');
  await page.getByRole('button', { name: '초기화', exact: true }).click();
  await resultRows.first().getByText('사용자 1', { exact: true }).waitFor();
  await savedButton.click();
  await savedSelect.selectOption({ label: '검토할 행' });
  await savedConditions.getByRole('button', { name: '적용', exact: true }).click();
  await savedConditions.waitFor({ state: 'detached' });
  await resultRows.first().getByText('사용자 205', { exact: true }).waitFor();
  if (await page.getByLabel('필터 2 값', { exact: true }).inputValue() !== '90' ||
      await page.getByLabel('일치 조건').inputValue() !== 'any' ||
      await page.getByLabel('정렬 1 NULL 순서').inputValue() !== 'first') {
    throw new Error('SQLite did not restore the saved filter and sort controls.');
  }
  await page.getByLabel('필터 2 값', { exact: true }).fill('205');
  await savedButton.click();
  await savedSelect.selectOption({ label: '검토할 행' });
  await savedConditions.getByRole('button', { name: '현재 조건으로 바꾸기', exact: true }).click();
  await savedConditions.getByRole('button', { name: '조건 바꾸기', exact: true }).click();
  await savedConditions.getByText('조회 조건을 저장했습니다.').waitFor();
  await savedConditions.getByRole('button', { name: '닫기', exact: true }).click();
  await page.getByRole('button', { name: '초기화', exact: true }).click();
  await resultRows.first().getByText('사용자 1', { exact: true }).waitFor();
  await savedButton.click();
  await savedSelect.selectOption({ label: '검토할 행' });
  await savedConditions.getByRole('button', { name: '적용', exact: true }).click();
  await resultRows.first().getByText('사용자 205', { exact: true }).waitFor();
  if (await page.getByLabel('필터 2 값', { exact: true }).inputValue() !== '205') {
    throw new Error('SQLite did not reload the replacement filter.');
  }
  await savedButton.click();
  await savedSelect.selectOption({ label: '검토할 행' });
  await savedConditions.getByRole('button', { name: '삭제', exact: true }).click();
  await savedConditions.getByRole('button', { name: '조건 삭제', exact: true }).click();
  await savedConditions.getByText('저장된 조건이 없습니다.').waitFor();
  await savedConditions.getByRole('button', { name: '닫기', exact: true }).click();
  await page.getByRole('button', { name: '초기화', exact: true }).click();
  await resultRows.first().getByText('사용자 1', { exact: true }).waitFor();
  await page.getByText('필터 및 정렬', { exact: true }).click();

  await editorToggle.press('Enter');
  await page.getByLabel('SQL 쿼리').fill('SELECT name FROM people WHERE id >= :first AND :key = :key ORDER BY id');
  const split = page.getByRole('button', { name: '화면 분할', exact: true });
  await split.click();
  await page.getByRole('heading', { name: '터미널', exact: true }).waitFor();
  const separator = page.getByRole('separator', { name: '데이터베이스 창 크기', exact: true });
  await separator.press('ArrowRight');
  if (await separator.getAttribute('aria-valuenow') !== '55') throw new Error('Keyboard resizing did not move the split.');
  await page.getByLabel('분할 방향', { exact: true }).selectOption('stack');
  if (await separator.getAttribute('aria-orientation') !== 'horizontal') throw new Error('Stacked panes kept a vertical separator.');
  const handle = await separator.boundingBox();
  await page.mouse.move(handle.x + handle.width / 2, handle.y + handle.height / 2);
  await page.mouse.down();
  await page.mouse.move(handle.x + handle.width / 2, handle.y + handle.height / 2 - 40, { steps: 4 });
  await page.mouse.up();
  if (Number(await separator.getAttribute('aria-valuenow')) >= 55) throw new Error('Dragging did not resize the stacked panes.');
  await page.getByLabel('두 번째 도구', { exact: true }).selectOption('network');
  await page.getByRole('heading', { name: '로컬 포트', exact: true }).waitFor();
  await page.getByRole('heading', { name: '터미널', exact: true }).waitFor({ state: 'hidden' });
  await page.getByText('배치 설정', { exact: true }).click();
  const editArea = page.getByLabel('편집할 영역', { exact: true });
  const replaceTool = page.getByLabel('영역에 표시할 도구', { exact: true });
  await editArea.selectOption('network');
  await page.getByLabel('새 분할 방향', { exact: true }).selectOption('side');
  await page.getByRole('button', { name: '영역 나누기', exact: true }).click();
  await page.getByRole('separator', { name: '네트워크 창 크기', exact: true }).waitFor();
  await page.getByRole('heading', { name: '터미널', exact: true }).waitFor();
  await replaceTool.selectOption('files');
  await page.locator('#workspace-pane-files').waitFor();
  await page.locator('#workspace-pane-network').waitFor({ state: 'hidden' });
  await replaceTool.selectOption('terminal');
  const idsInPaneOrder = () => page.locator('#workspace-panes > .workspace-pane-slot:visible > div')
    .evaluateAll(nodes => nodes.map(node => node.id.replace('workspace-pane-', '')).join(','));
  if (await idsInPaneOrder() !== 'workspace,terminal,files') throw new Error('Selecting an existing tool did not swap pane positions.');
  await page.getByRole('button', { name: '영역 닫기', exact: true }).click();
  if (await idsInPaneOrder() !== 'workspace,files') throw new Error('Closing a pane affected another tool.');
  await page.getByRole('button', { name: '2×2 배치', exact: true }).click();
  if (await idsInPaneOrder() !== 'workspace,files,terminal,rdp') throw new Error('The four-pane preset did not preserve the visible tools.');
  await page.getByText('배치 설정', { exact: true }).press('Escape');
  const topDivider = page.getByRole('separator', { name: '데이터베이스 창 크기', exact: true });
  const bottomDivider = page.getByRole('separator', { name: '터미널 창 크기', exact: true });
  await bottomDivider.press('ArrowRight');
  if (await bottomDivider.getAttribute('aria-valuenow') !== '55' || await topDivider.getAttribute('aria-valuenow') !== '50') {
    throw new Error('A nested divider changed the size of another row.');
  }
  if (!(await editor.inputValue()).startsWith('SELECT name FROM people')) throw new Error('Splitting the workspace changed the SQL draft.');
  await split.click();
  await separator.waitFor({ state: 'hidden' });
  await page.getByRole('button', { name: '쿼리 실행' }).click();
  await page.getByRole('heading', { name: 'SQL 매개변수' }).waitFor();
  await page.getByLabel(':first 형식').selectOption('integer');
  await page.getByLabel(':first 값', { exact: true }).fill('9223372036854775808');
  const parameterSecret = "synthetic' filter %_";
  await page.getByLabel(':key 값 숨기기').check();
  const secretField = page.getByLabel(':key 값', { exact: true });
  if (await secretField.getAttribute('type') !== 'password') throw new Error('SQL parameter mask did not apply.');
  await secretField.fill(parameterSecret);
  await page.getByRole('button', { name: '매개변수로 실행' }).click();
  await page.getByRole('alert').getByText(/64비트 정수 범위/).waitFor();
  if (await secretField.inputValue() !== parameterSecret) throw new Error('Correctable input was lost after validation failure.');
  await page.getByLabel(':first 값', { exact: true }).fill('2');
  const parameterSets = page.getByRole('group', { name: '매개변수 세트', exact: true });
  await parameterSets.getByText('세트 저장', { exact: true }).click();
  await parameterSets.getByLabel('세트 이름', { exact: true }).fill('SQLite 기본값');
  await parameterSets.getByRole('checkbox', { name: '기본 세트', exact: true }).check();
  await parameterSets.getByRole('button', { name: '새 세트로 저장', exact: true }).click();
  await parameterSets.getByText('매개변수 세트를 저장했습니다.', { exact: true }).waitFor();
  await page.getByRole('button', { name: '매개변수로 실행' }).click();
  await resultRows.first().getByText('사용자 2', { exact: true }).waitFor();
  await page.getByRole('button', { name: '다음 페이지' }).click();
  await resultRows.first().getByText('사용자 102', { exact: true }).waitFor();
  const sqlCsv = path.join(path.dirname(database), 'bound-results.csv');
  await page.getByRole('button', { name: '결과 내보내기' }).click();
  await exportDialog.getByLabel('새 CSV 파일 경로').fill(filteredCsv);
  await exportDialog.getByRole('button', { name: 'CSV 저장' }).click();
  await exportDialog.getByRole('alert').getByText(/이미 있습니다/).waitFor();
  await exportDialog.getByLabel('새 CSV 파일 경로').fill(sqlCsv);
  await exportDialog.getByLabel('열 이름 포함').uncheck();
  await exportDialog.getByRole('button', { name: 'CSV 저장' }).click();
  await page.getByRole('status').getByText('CSV 내보내기 완료').waitFor();
  const sqlCsvLines = fs.readFileSync(sqlCsv, 'utf8').trimEnd().split('\r\n');
  if (sqlCsvLines.length !== 204 || sqlCsvLines[0] !== '"사용자 2"' || sqlCsvLines.at(-1) !== '"사용자 205"') {
    throw new Error('CSV lost the bound input or included a disabled header.');
  }
  const sqlJson = path.join(path.dirname(database), 'bound-results.json');
  await page.getByRole('button', { name: '결과 내보내기' }).click();
  await exportDialog.getByLabel('파일 형식').selectOption('JSON');
  await exportDialog.getByLabel('새 JSON 파일 경로').fill(sqlJson);
  await exportDialog.getByRole('button', { name: 'JSON 저장' }).click();
  await page.getByRole('status').getByText('JSON 내보내기 완료').waitFor();
  const exportedJson = JSON.parse(fs.readFileSync(sqlJson, 'utf8'));
  if (exportedJson.version !== 1 || exportedJson.columns.join(',') !== 'name' || exportedJson.rows.length !== 204 || exportedJson.rows[0][0] !== '사용자 2' || exportedJson.rows.at(-1)[0] !== '사용자 205') {
    throw new Error('JSON lost the bound input or exported only one page.');
  }

  await page.getByRole('button', { name: '실행 계획', exact: true }).click();
  await parameterSets.getByText('숨김 값은 다시 입력하세요.', { exact: true }).waitFor();
  if (await page.getByLabel(':first 형식').inputValue() !== 'integer' || await page.getByLabel(':first 값', { exact: true }).inputValue() !== '2') {
    throw new Error('The saved SQLite default did not retain its typed value.');
  }
  if (await secretField.inputValue() !== '' || await secretField.getAttribute('type') !== 'password' ||
      await page.getByRole('button', { name: '매개변수로 실행' }).isEnabled()) {
    throw new Error('The saved SQLite set did not require reentry for its hidden value.');
  }
  await page.getByLabel(':key 값', { exact: true }).fill(parameterSecret);
  await page.getByRole('button', { name: '매개변수로 실행' }).click();
  const plan = page.getByRole('region', { name: 'SQLite 실행 계획' });
  await plan.getByText(/SEARCH people USING INTEGER PRIMARY KEY/).waitFor();
  await resultRows.first().getByText('사용자 102', { exact: true }).waitFor();
  if ((await plan.innerText()).includes(parameterSecret)) throw new Error('Query plan exposed a parameter value.');
  await page.getByLabel('SQL 쿼리').fill('SELECT name FROM people ORDER BY note DESC');
  await plan.waitFor({ state: 'detached' });
  await page.getByRole('button', { name: '실행 계획', exact: true }).click();
  await plan.getByText('USE TEMP B-TREE FOR ORDER BY', { exact: true }).waitFor();
  await page.getByLabel('SQL 쿼리').fill('SELECT name FROM people WHERE id = 1 UNION ALL SELECT name FROM people WHERE id = 2');
  await page.getByRole('button', { name: '실행 계획', exact: true }).click();
  await plan.getByText('COMPOUND QUERY', { exact: true }).waitFor();
  await plan.locator('.sqlite-plan-branch').first().waitFor();
  await plan.getByRole('button', { name: '실행 계획 닫기' }).click();
  await plan.waitFor({ state: 'detached' });

  await page.getByLabel('SQL 쿼리').fill('DELETE FROM people');
  await page.getByRole('button', { name: '실행 계획', exact: true }).click();
  await page.getByRole('alert').getByText('이 연결에서는 읽기 전용 쿼리만 실행할 수 있습니다.').waitFor();
  await page.getByRole('button', { name: '쿼리 실행' }).click();
  await page.getByRole('alert').getByText('이 연결에서는 읽기 전용 쿼리만 실행할 수 있습니다.').waitFor();
  await page.getByLabel('SQL 쿼리').fill('SELECT COUNT(*) AS total FROM people');
  await page.getByRole('button', { name: '쿼리 실행' }).click();
  await page.getByRole('cell', { name: '205', exact: true }).waitFor();

  await page.getByLabel('SQL 쿼리').fill('WITH RECURSIVE numbers(n) AS (VALUES(1) UNION ALL SELECT n + 1 FROM numbers WHERE n < 1000000000) SELECT sum(n) FROM numbers');
  await page.getByRole('button', { name: '쿼리 실행' }).click();
  const queryActivity = page.getByRole('contentinfo', { name: '작업 공간 상태' }).getByRole('status');
  await queryActivity.getByText('SQLite 쿼리 실행 중', { exact: true }).waitFor();
  await page.getByRole('button', { name: '쿼리 중단' }).waitFor();
  await page.waitForTimeout(250);
  await editorToggle.press('Enter');
  await editor.waitFor({ state: 'hidden' });
  await page.getByRole('button', { name: '쿼리 중단' }).click();
  await page.getByRole('status').getByText('쿼리가 중단되었습니다. 읽기 전용 연결이 닫혔습니다.').waitFor();
  await queryActivity.getByText(/SQLite 쿼리/).waitFor({ state: 'hidden' });
  await editorToggle.press('Enter');
  await page.getByRole('button', { name: '쿼리 실행' }).click();
  await page.getByRole('status').getByText('쿼리 실행 시간 10초를 초과해 중단되었습니다. 조건을 줄여 다시 실행하세요.').waitFor({ timeout: 20000 });
  await page.getByLabel('SQL 쿼리').fill('SELECT COUNT(*) AS total FROM people');
  await page.getByRole('button', { name: '쿼리 실행' }).click();
  await page.getByRole('cell', { name: '205', exact: true }).waitFor();

  await people.click();
  await editor.waitFor({ state: 'hidden' });
  await editorToggle.press('Enter');
  if (await editor.inputValue() !== 'SELECT COUNT(*) AS total FROM people') throw new Error('Browsing an object replaced the SQL draft.');
  await editorToggle.press('Enter');
  await page.getByRole('button', { name: '1행 편집', exact: true }).click();
  await page.getByLabel('변경할 열').selectOption('name');
  await page.getByLabel('변경할 값').fill('수정된 사용자');
  await page.getByRole('button', { name: '변경 미리보기' }).click();
  await page.getByText('변경 미리보기 · 1행 / 1열').waitFor();
  if (scalar('SELECT name FROM people WHERE id=1') !== '사용자 1') throw new Error('Preview unexpectedly modified the database.');
  await page.getByRole('button', { name: '변경 적용' }).click();
  await page.getByText('셀 변경 완료 · 저장 값 검증됨').waitFor();
  if (scalar('SELECT name FROM people WHERE id=1') !== '수정된 사용자') throw new Error('Confirmed edit was not saved.');

  await page.getByRole('button', { name: '2행 편집', exact: true }).click();
  await page.getByLabel('변경할 열').selectOption('name');
  await page.getByLabel('변경할 값').fill('충돌로 저장되면 안 됨');
  await page.getByRole('button', { name: '변경 미리보기' }).click();
  await page.getByText('변경 미리보기 · 1행 / 1열').waitFor();
  mutateFixture("UPDATE people SET note='concurrent-change' WHERE id=2");
  await page.getByRole('button', { name: '변경 적용' }).click();
  await page.getByRole('alert').getByText(/행이 변경되어 적용하지 않았습니다/).waitFor();
  if (scalar('SELECT name FROM people WHERE id=2') !== '사용자 2') throw new Error('A conflicting edit was saved.');
  await page.getByRole('button', { name: '닫기', exact: true }).last().click();
  await edit.getByRole('button', { name: '변경 버리기', exact: true }).click();

  await chooseDatabase(page, 'SQLite');
  await page.getByLabel('이름', { exact: true }).fill('운영 DB');
  await page.getByLabel('SQLite 파일 경로').fill(database);
  await page.getByLabel('환경').selectOption('PROD');
  await page.getByRole('button', { name: '저장' }).click();
  await people.click();
  await page.getByRole('button', { name: '1행 편집', exact: true }).click();
  await page.getByLabel('변경할 열').selectOption('note');
  await edit.getByLabel('새 값의 형식').selectOption('text');
  await page.getByLabel('변경할 값').fill('운영 메모');
  await page.getByRole('button', { name: '변경 미리보기' }).click();
  await page.getByRole('button', { name: '변경 적용' }).click();
  await page.getByRole('alert').getByText('운영 환경을 확인하려면 PROD를 입력하세요.').waitFor();
  if (scalar('SELECT note FROM people WHERE id=1') !== 'NULL') throw new Error('PROD edit bypassed confirmation.');
  await edit.getByLabel('운영 환경 확인', { exact: true }).fill('PROD');
  await page.getByRole('button', { name: '변경 적용' }).click();
  await page.getByText('셀 변경 완료 · 저장 값 검증됨').waitFor();
  if (scalar('SELECT note FROM people WHERE id=1') !== '운영 메모') throw new Error('Confirmed PROD edit was not saved.');

  const backupPath = path.join(path.dirname(database), `backup-${randomUUID()}.sqlite`);
  await page.getByRole('button', { name: '백업', exact: true }).click();
  await page.getByLabel('새 백업 파일 경로').fill(database);
  await page.getByRole('button', { name: '백업 만들기' }).click();
  await page.getByRole('alert').getByText('같은 이름의 파일이 이미 있습니다. 새 경로를 선택하세요.').waitFor();
  await page.getByLabel('새 백업 파일 경로').fill(backupPath);
  await page.getByRole('button', { name: '백업 만들기' }).click();
  await page.getByText('백업 생성 완료 · 무결성 검사 통과').waitFor();
  const restoredPath = path.join(path.dirname(database), `restored-${randomUUID()}.sqlite`);
  const originalBackup = fs.readFileSync(backupPath);
  const backupSha = createHash('sha256').update(originalBackup).digest('hex');
  mutateFixture("UPDATE people SET name='백업 이후 변경' WHERE id=1");
  await page.getByRole('button', { name: 'SQLite 백업 복원' }).click();
  await page.getByLabel('백업 파일 경로').fill(backupPath);
  await page.getByLabel('새 복원 파일 경로').fill(database);
  await page.getByRole('button', { name: '복원 미리보기' }).click();
  await page.getByRole('alert').getByText('복원 대상 파일이 이미 있습니다.', { exact: false }).waitFor();
  await page.getByLabel('새 복원 파일 경로').fill(restoredPath);
  await page.getByRole('button', { name: '복원 미리보기' }).click();
  const restoreDialog = page.getByRole('dialog', { name: 'SQLite 백업 복원' });
  await restoreDialog.getByText(backupSha, { exact: true }).waitFor();
  await restoreDialog.getByText('객체 1개 · 일반 테이블 1개 · 205행', { exact: false }).waitFor();
  await page.keyboard.press('Enter');
  if (fs.existsSync(restoredPath)) throw new Error('Preview published a file before restore confirmation.');
  await page.getByRole('button', { name: '새 파일로 복원' }).click();
  await page.getByRole('status').getByText('SQLite 복원 완료 · 검증 통과').waitFor();
  if (!fs.readFileSync(restoredPath).equals(originalBackup)) throw new Error('Restored database differs from the verified backup.');
  if (scalar('SELECT name FROM people WHERE id=1') !== '백업 이후 변경') throw new Error('Restore altered the active database.');
  await chooseDatabase(page, 'SQLite');
  await page.getByLabel('이름', { exact: true }).fill('복원 검증');
  await page.getByLabel('SQLite 파일 경로').fill(restoredPath);
  await page.getByRole('button', { name: '저장' }).click();
  await people.click();
  await page.getByText('100개 행', { exact: true }).waitFor();
  await editorToggle.press('Enter');
  await page.getByLabel('SQL 쿼리').fill('SELECT COUNT(*) AS total FROM people');
  await page.getByRole('button', { name: '쿼리 실행' }).click();
  await page.getByRole('cell', { name: '205', exact: true }).waitFor();
  await page.getByLabel('SQL 쿼리').fill('SELECT name FROM people WHERE id=1');
  await page.getByRole('button', { name: '쿼리 실행' }).click();
  await page.getByRole('cell', { name: '수정된 사용자', exact: true }).waitFor();
  await page.getByRole('button', { name: '작업 기록' }).click();
  await page.getByRole('heading', { name: '작업 기록' }).waitFor();
  await page.getByText('SQLite 백업', { exact: true }).first().waitFor();
  await page.getByText('SQLite 복원', { exact: true }).first().waitFor();
  await page.getByText('SQLite CSV 내보내기', { exact: true }).first().waitFor();
  await page.getByText('SQLite JSON 내보내기', { exact: true }).first().waitFor();
  await page.getByText('SQLite 셀 변경', { exact: true }).first().waitFor();
  await page.getByText('실패', { exact: true }).first().waitFor();
  await page.getByText('완료', { exact: true }).first().waitFor();
  const history = await page.locator('.audit-panel').innerText();
  if ([database, backupPath, restoredPath, filteredCsv, sqlCsv, sqlJson, backupSha, parameterSecret, 'DELETE FROM people', '수정된 사용자', '운영 메모', 'concurrent-change'].some(privateValue => history.includes(privateValue))) {
    throw new Error('Audit UI unexpectedly included a file path, SQL text, or row data.');
  }

  await page.getByRole('button', { name: '작업 기록' }).click();
  const projectSelector = page.getByLabel('프로젝트', { exact: true });
  const sourceProject = await projectSelector.inputValue();
  await page.getByRole('button', { name: 'SSH 연결 추가' }).click();
  await page.getByLabel('연결 이름').fill('복제할 SSH');
  await page.getByLabel('호스트 또는 IP', { exact: true }).fill('example.test');
  await page.getByLabel('사용자 이름', { exact: true }).fill('stackport');
  await page.getByRole('button', { name: '저장', exact: true }).click();
  await page.getByRole('button', { name: 'SSH 복제할 SSH 연결' }).waitFor();
  await page.keyboard.press('Control+Shift+P');
  await commandSearch.fill('복제할 ssh');
  await palette.getByRole('option', { name: /복제할 SSH/ }).click();
  const sshDialog = page.getByRole('dialog', { name: 'SSH 연결', exact: true });
  await sshDialog.getByRole('button', { name: '지문 확인', exact: true }).waitFor();
  await page.keyboard.press('Control+Shift+P');
  await palette.waitFor({ state: 'hidden' });
  await sshDialog.getByRole('button', { name: '닫기', exact: true }).click();
  const projectManagement = explorer.getByRole('button', { name: '프로젝트 관리', exact: true });
  await projectManagement.click();
  await projectManagement.press('Escape');
  assert.equal(await projectManagement.getAttribute('aria-expanded'), 'false');
  await explorerSearch.fill('example.test');
  await projectManagement.click();
  await page.getByRole('button', { name: '복제', exact: true }).click();
  await page.getByLabel('이름', { exact: true }).fill('E2E 복제본');
  await page.getByRole('button', { name: '프로젝트 복제', exact: true }).click();
  await page.getByRole('option', { name: 'E2E 복제본' }).waitFor({ state: 'attached' });
  if (await projectSelector.inputValue() === sourceProject) throw new Error('Duplicated project was not selected.');
  assert.equal(await explorerSearch.inputValue(), '');
  await page.getByRole('button', { name: 'SSH 복제할 SSH 연결' }).waitFor();
  await page.getByRole('button', { name: /운영 DB.*PROD/ }).click();
  await people.click();
  await page.getByText('백업 이후 변경', { exact: true }).waitFor();
  const copyProject = await projectSelector.inputValue();
  await projectManagement.click();
  await page.getByRole('button', { name: '보관', exact: true }).click();
  await page.getByRole('button', { name: '프로젝트 보관', exact: true }).click();
  await page.getByRole('option', { name: 'E2E 복제본' }).waitFor({ state: 'detached' });
  if (await projectSelector.inputValue() !== sourceProject) throw new Error('Archiving did not switch to the remaining active project.');
  await projectManagement.click();
  await page.getByRole('button', { name: '보관된 프로젝트', exact: true }).click();
  const archiveDialog = page.getByRole('dialog', { name: '보관된 프로젝트' });
  await archiveDialog.getByText('E2E 복제본', { exact: true }).waitFor();
  await archiveDialog.getByRole('button', { name: 'E2E 복제본 다시 활성화' }).click();
  await page.getByRole('option', { name: 'E2E 복제본' }).waitFor({ state: 'attached' });
  if (await projectSelector.inputValue() !== copyProject) throw new Error('Reactivation did not restore the original project ID.');
  await page.getByRole('button', { name: 'SSH 복제할 SSH 연결' }).waitFor();
  await page.getByRole('button', { name: /운영 DB.*PROD/ }).waitFor();
  const copiedWorkspace = path.join(path.dirname(database), 'copied-workspace');
  await projectManagement.click();
  await page.getByRole('button', { name: '데이터 복사', exact: true }).click();
  const copyDialog = page.getByRole('dialog', { name: '작업 공간 데이터 복사' });
  await copyDialog.getByLabel('새 데이터 폴더 경로').fill(path.dirname(database));
  await copyDialog.getByRole('button', { name: '복사 미리보기' }).click();
  await copyDialog.getByRole('alert').getByText(/이미 있습니다/).waitFor();
  await copyDialog.getByLabel('새 데이터 폴더 경로').fill(copiedWorkspace);
  await copyDialog.getByRole('button', { name: '복사 미리보기' }).click();
  await copyDialog.getByText('workspace.sqlite', { exact: true }).waitFor();
  if (fs.existsSync(copiedWorkspace)) throw new Error('Preview created the destination directory.');
  await copyDialog.getByRole('button', { name: '복사 시작', exact: true }).click();
  await copyDialog.getByRole('status').getByText('작업 공간 복사 완료').waitFor();
  const backupBytes = fs.readFileSync(path.join(copiedWorkspace, 'workspace.sqlite'));
  const expectedDigest = createHash('sha256').update(backupBytes).digest('hex');
  await copyDialog.getByText('SHA-256 ' + expectedDigest, { exact: true }).waitFor();
  await copyDialog.getByRole('button', { name: '완료', exact: true }).click();
  await copyDialog.waitFor({ state: 'hidden' });
  const { DatabaseSync } = require('node:sqlite');
  const copiedMetadata = new DatabaseSync(path.join(copiedWorkspace, 'workspace.sqlite'), { readOnly: true });
  if (copiedMetadata.prepare('SELECT count(*) AS count FROM projects WHERE id IN (?, ?)').get(sourceProject, copyProject).count !== 2) {
    throw new Error('Copied workspace lost project definitions.');
  }
  copiedMetadata.close();

  await page.keyboard.press('Control+Shift+P');
  await commandSearch.fill('E2E 테스트');
  await palette.getByRole('option', { name: /E2E 테스트.*프로젝트/ }).click();
  if (await projectSelector.inputValue() !== sourceProject) throw new Error('The palette opened a different project.');
  await page.keyboard.press('Control+Shift+P');
  await commandSearch.fill('복원 검증');
  await palette.getByRole('option', { name: /복원 검증.*SQLite 연결/ }).click();
  await page.getByRole('heading', { name: /복원 검증/ }).waitFor();

  await verifyDatabaseExplorer(page);
  if (errors.length) throw new Error(`Page errors: ${errors.join('\n')}`);
  console.log('SQLite browsing, cancellation, editing, CSV/JSON/XML import, restore, audit, project lifecycle and workspace copy passed.');
  await browser.close();
}

async function verifySqliteBackupSql(page, errors) {
  const command = (name, args) => page.evaluate(({ name, args }) => window.__TAURI_INTERNALS__.invoke(name, args), { name, args });
  const progressCommand = (name, args) => page.evaluate(async ({ name, args }) => {
    const ipc = window.__TAURI_INTERNALS__;
    const channel = ipc.transformCallback(() => {}, false);
    try { return await ipc.invoke(name, { ...args, progress: `__CHANNEL__:${channel}` }); }
    finally { ipc.unregisterCallback(channel); }
  }, { name, args });
  const root = path.dirname(database);
  const prepare = (file, sql) => execFileSync(python, ['-c', 'import sqlite3,sys\nwith sqlite3.connect(sys.argv[1]) as db: db.executescript(sys.argv[2])', file, sql]);
  prepare(database, `
    PRAGMA user_version=72;
    PRAGMA application_id=305419896;
    CREATE TABLE parent(id INTEGER PRIMARY KEY AUTOINCREMENT, note TEXT);
    CREATE TABLE child(id INTEGER PRIMARY KEY, owner INTEGER REFERENCES parent(id), body BLOB);
    CREATE TABLE slots(rowid TEXT, raw BLOB, note TEXT, scaled REAL, exact_int INTEGER, sum_value INT GENERATED ALWAYS AS (length(rowid)+1) STORED);
    CREATE TABLE descending(id INTEGER PRIMARY KEY DESC, value TEXT);
    CREATE TABLE natural(k TEXT PRIMARY KEY, label) WITHOUT ROWID;
    INSERT INTO parent VALUES(2, '원본 ''문자열''');
    INSERT INTO parent VALUES(99, 'deleted');
    DELETE FROM parent WHERE id=99;
    INSERT INTO child VALUES(3,2,zeroblob(1200000));
    INSERT INTO slots(_rowid_,rowid,raw,note,scaled,exact_int) VALUES(-23,'shadow',X'00ff',CAST(X'410042ff' AS TEXT),1.2345678901234567,-9223372036854775808);
    INSERT INTO descending(rowid,id,value) VALUES(101,5,'desc');
    INSERT INTO natural VALUES('A',NULL);
    CREATE INDEX child_owner ON child(owner);
    CREATE VIEW owned AS SELECT parent.note, child.id FROM parent JOIN child ON parent.id=child.owner;
    CREATE TRIGGER after_child AFTER INSERT ON child BEGIN UPDATE parent SET note=note||';trigger' WHERE id=NEW.owner; END;
  `);
  const project = await command('create_project', { name: '백업 SQL 왕복 검증' });
  const origin = await command('create_sqlite_profile', { projectId: project.id, name: 'SQLite 덤프 원본', path: database, environment: 'DEV' });
  const backupFolder = path.join(root, 'SQLite backup');
  const sqlFolder = path.join(root, 'SQLite SQL');
  fs.mkdirSync(backupFolder);
  fs.mkdirSync(sqlFolder);
  const { plan } = await command('save_sqlite_backup_plan', { profileId: origin.id, input: {
    revision: null, directory: backupFolder, prefix: 'sqlite-sql', interval_minutes: null, retention_days: 7, retry_limit: 0, next_at: null,
  } });
  const run = await command('run_sqlite_backup_plan', { profileId: origin.id, revision: plan.revision });
  assert.equal(run.status, 'succeeded');
  const sha = bytes => createHash('sha256').update(bytes).digest('hex');
  const evidence = sha(fs.readFileSync(run.path));
  assert.equal(run.artifact.sha256, evidence);
  await page.getByRole('button', { name: '작업 기록', exact: true }).click();
  await page.getByRole('button', { name: '백업 실행', exact: true }).click();
  const history = page.getByRole('region', { name: '백업 실행 기록', exact: true });
  const row = history.getByRole('listitem').filter({ hasText: origin.name });
  const convertRow = row.getByRole('button', { name: 'SQL로 변환', exact: true });
  const converter = history.getByRole('button', { name: '백업 SQL 변환', exact: true });
  const dialog = page.getByRole('dialog', { name: 'SQLite 백업 SQL 변환', exact: true });
  const source = dialog.getByLabel('백업 파일 경로', { exact: true });
  const destination = dialog.getByLabel('SQL 파일 경로', { exact: true });
  const submit = dialog.getByRole('button', { name: 'SQL 파일 만들기', exact: true });
  const close = () => dialog.getByRole('button', { name: '닫기', exact: true }).last().click();
  const openFile = async () => {
    await converter.click();
    await page.getByLabel('백업 파일 종류', { exact: true }).selectOption('sqlite');
    await dialog.waitFor();
  };
  const outputs = {};
  for (const mode of ['all', 'schema', 'data']) {
    const output = outputs[mode] = path.join(sqlFolder, mode + '.sql');
    if (mode === 'all') {
      await convertRow.click();
      assert.equal(await source.isEditable(), false);
    } else {
      await openFile();
      await source.fill(run.path);
    }
    await destination.fill(output);
    await dialog.getByLabel('변환할 내용', { exact: true }).selectOption(mode);
    await submit.click();
    const failed = dialog.getByRole('alert');
    await dialog.getByText('SQL 파일을 저장했습니다.', { exact: true }).or(failed).first().waitFor();
    if (await failed.count()) assert.fail(await failed.innerText());
    const bytes = fs.readFileSync(output);
    const sql = bytes.toString('utf8');
    assert.equal(/CREATE TRIGGER after_child/.test(sql), mode !== 'data');
    assert.equal(/INSERT INTO main\."child"/.test(sql), mode !== 'schema');
    await dialog.getByText(evidence, { exact: true }).waitFor();
    await dialog.getByText(sha(bytes), { exact: true }).waitFor();
    await close();
  }
  assert.equal(sha(fs.readFileSync(run.path)), evidence);
  assert.ok(fs.statSync(outputs.all).size > 2 * 1024 * 1024);

  const rejected = path.join(sqlFolder, 'rejected.sql');
  const size = fs.statSync(run.path).size;
  fs.appendFileSync(run.path, 'modified');
  try {
    await convertRow.click();
    await destination.fill(rejected);
    await submit.click();
    await dialog.getByRole('alert').getByText(/지문이 실행 기록과 다릅니다/).waitFor();
    await close();
  } finally { fs.truncateSync(run.path, size); }
  await openFile();
  await source.fill(run.path);
  await destination.fill(outputs.all);
  await submit.click();
  await dialog.getByRole('alert').getByText(/같은 이름의 파일이 있습니다/).waitFor();
  await close();
  const vtab = path.join(backupFolder, 'virtual.sqlite');
  prepare(vtab, 'CREATE VIRTUAL TABLE unsupported USING fts5(text);');
  await assert.rejects(progressCommand('convert_sqlite_backup_sql', { request: randomUUID(), input: { source: { kind: 'file', path: vtab }, contents: 'all', destination: rejected } }), /가상 테이블/);
  assert.deepEqual(fs.readdirSync(sqlFolder).sort(), ['all.sql', 'data.sql', 'schema.sql']);

  const restored = path.join(root, 'restored.sqlite');
  prepare(restored, 'PRAGMA user_version=0;');
  const target = await command('create_sqlite_profile', { projectId: project.id, name: 'SQLite 덤프 복원 대상', path: restored, environment: 'DEV' });
  const apply = async file => progressCommand('execute_sqlite_sql_file', { token: await command('prepare_query'),
    input: { profile: target, path: file, confirmed: true, confirmation: '' } });
  const report = await apply(outputs.all);
  assert.equal(report.transaction, 'committed', JSON.stringify(report));
  const wrongEncoding = path.join(root, 'utf16.sqlite');
  prepare(wrongEncoding, "PRAGMA encoding='UTF-16le'; CREATE TABLE existing(id INTEGER);");
  const incompatible = await command('create_sqlite_profile', { projectId: project.id, name: 'UTF-16 대상', path: wrongEncoding, environment: 'DEV' });
  const refusal = await progressCommand('execute_sqlite_sql_file', { token: await command('prepare_query'),
    input: { profile: incompatible, path: outputs.all, confirmed: true, confirmation: '' } });
  assert.equal(refusal.transaction, 'rolled_back', JSON.stringify(refusal));
  assert.match(refusal.error.message, /UTF-8 SQLite 대상 파일/);
  const inspect = file => JSON.parse(execFileSync(python, ['-c', [
    'import sqlite3,sys,json',
    'sys.stdout.reconfigure(encoding="utf-8")',
    'with sqlite3.connect(sys.argv[1]) as db:',
    '  queries = ["PRAGMA user_version", "PRAGMA application_id", "SELECT * FROM sqlite_sequence", "SELECT * FROM owned", "SELECT id,owner,length(body) FROM child", "SELECT _rowid_, rowid, hex(raw), hex(note), scaled, CAST(exact_int AS TEXT), sum_value FROM slots", "SELECT rowid,* FROM descending", "SELECT * FROM natural", "PRAGMA foreign_key_check", "SELECT type,name FROM sqlite_schema ORDER BY type,name"]',
    '  print(json.dumps([db.execute(q).fetchall() for q in queries],ensure_ascii=False))',
  ].join('\n'), file], { encoding: 'utf8' }));
  assert.deepEqual(inspect(restored), inspect(database));
  const emptySource = path.join(root, 'empty source.sqlite');
  const emptyScript = path.join(sqlFolder, 'empty.sql');
  prepare(emptySource, 'CREATE TABLE unused(id INT);');
  await progressCommand('convert_sqlite_backup_sql', { request: randomUUID(), input: {
    source: { kind: 'file', path: emptySource }, contents: 'data', destination: emptyScript,
  } });
  const empty = await apply(emptyScript);
  assert.equal(empty.transaction, 'committed', JSON.stringify(empty));
  assert.equal(empty.statements, 0);
  assert.deepEqual(inspect(restored), inspect(database));
  const { events } = await command('list_audit_events', { before: null });
  assert.equal(events.filter(event => event.operation === 'sqlite.backup.sql' && event.outcome === 'succeeded').length, 4);
  assert.deepEqual(errors, []);
  console.log('SQLite backup history and local conversion, three scopes, checksums, rejection cleanup and schema/data roundtrip passed.');
}

async function verifySqliteViewDesigner(page, errors) {
  const { DatabaseSync } = require('node:sqlite');
  const source = new DatabaseSync(database);
  const category = "부서 '특별'; 기록";
  const name = '집계 "현황"';
  const quoted = '"집계 ""현황"""';
  const root = path.dirname(database);
  const command = (name, args) => page.evaluate(({ name, args }) => window.__TAURI_INTERNALS__.invoke(name, args), { name, args });
  const snapshot = (file, read) => {
    const connection = new DatabaseSync(path.join(root, file), { readOnly: true });
    try { return read(connection); } finally { connection.close(); }
  };
  try {
    source.exec(`CREATE TABLE view_teams(team TEXT PRIMARY KEY);
      CREATE TABLE view_orders(id INTEGER PRIMARY KEY, team_code TEXT REFERENCES view_teams(team), category TEXT);
      CREATE TABLE view_notes(note TEXT);
      INSERT INTO view_teams VALUES ('영업'), ('기획');`);
    const insert = source.prepare('INSERT INTO view_orders(team_code, category) VALUES (?, ?)');
    insert.run('영업', category);
    insert.run('영업', category);
    insert.run('기획', '다른 주문');
    const project = await command('create_project', { name: 'SQLite 시각적 뷰 검증' });
    const profile = await command('create_sqlite_profile', { projectId: project.id, name: '뷰 편집 대상', path: database, environment: 'PROD' });
    const plan = (select, replace = false, view = name) => command('preview_sqlite_view', { profileId: profile.id, draft: { name: view, replace, select } });
    const applyPlan = (review, filename) => command('apply_schema_sync', { token: review.token, destination: path.join(root, filename), confirmed: true, production: 'PROD' });
    await assert.rejects(plan('SELECT 1; SELECT 2'), /문장은 하나/);
    await assert.rejects(plan('SELECT :condition'), /값이 확정된/);
    await assert.rejects(plan('SELECT 1', false, 'people'), /같은 이름/);
    await assert.rejects(plan('SELECT 1 AS a, 2 AS a'), /서로 다른 별칭/);
    const stale = await plan('SELECT team FROM view_teams');
    source.exec('CREATE TABLE before_view_review_change(id INTEGER);');
    await assert.rejects(applyPlan(stale, 'stale-before.sqlite'), /대상 구조가 변경/);
    assert.equal(fs.existsSync(path.join(root, 'stale-before.sqlite')), false);

    await page.reload();
    await page.getByLabel('프로젝트', { exact: true }).selectOption(project.id);
    await page.getByRole('button', { name: '뷰 편집 대상 PROD', exact: true }).click();
    const editor = page.getByRole('button', { name: 'SQL 편집기', exact: true });
    await editor.waitFor();
    if (await editor.getAttribute('aria-expanded') === 'false') await editor.click();
    const builder = page.getByRole('dialog', { name: '쿼리 빌더', exact: true });
    const save = page.getByRole('dialog', { name: 'SQLite 뷰 저장', exact: true });
    const scalarOn = (connection, sql) => Object.values(connection.prepare(sql).get())[0];

    async function compose(filter, verifyBack = false) {
      await page.getByRole('button', { name: '쿼리 빌더', exact: true }).click();
      const action = name => builder.getByRole('button', { name, exact: true });
      const choice = name => builder.getByRole('combobox', { name, exact: true });
      await action('view_teams 추가').click();
      await action('view_orders 추가').click();
      await choice('조인 1 유형').selectOption('LEFT');
      await action('조회 열 추가').click();
      await action('조회 열 추가').click();
      await choice('조회 열 2 함수').selectOption('COUNT');
      await choice('조회 열 2 원본').selectOption({ label: 'id' });
      await builder.getByRole('textbox', { name: '조회 열 2 별칭', exact: true }).fill('n');
      await builder.getByText('WHERE', { exact: true }).click();
      await action('WHERE 조건 추가').click();
      await choice('WHERE 1 열').selectOption({ label: 'category' });
      await builder.getByText('GROUP BY와 HAVING', { exact: true }).click();
      await action('그룹 열 추가').click();
      await action('HAVING 조건 추가').click();
      await builder.getByText('ORDER BY와 LIMIT', { exact: true }).click();
      await action('정렬 열 추가').click();
      await choice('ORDER BY 1 열').selectOption({ label: 'n' });
      await choice('ORDER BY 1 방향').selectOption('DESC');
      await action('뷰로 저장').click();
      if (verifyBack) {
        await save.getByRole('button', { name: '쿼리 빌더로 돌아가기', exact: true }).click();
        assert.equal(await action('뷰로 저장').evaluate(button => button === document.activeElement), true);
        assert.equal(await choice('ORDER BY 1 방향').inputValue(), 'DESC');
        await action('뷰로 저장').click();
      }
      await save.getByLabel(':where_1 값', { exact: true }).fill(filter);
      await save.getByLabel(':having_1 형식', { exact: true }).selectOption('integer');
      await save.getByLabel(':having_1 값', { exact: true }).fill('1');
    }

    async function confirm(filename) {
      const apply = save.getByRole('button', { name: '백업 후 적용', exact: true });
      await save.getByLabel('대상 사전 백업 경로').fill(path.join(root, filename));
      await save.getByLabel('선택한 대상 백업과 SQL을 검토했습니다.').check();
      assert.equal(await apply.isDisabled(), true);
      await save.getByLabel('운영 환경 확인').fill('PROD');
      await apply.click();
      await save.getByText(`${name} 뷰 저장 완료`, { exact: true }).waitFor();
      await save.getByRole('button', { name: '닫기', exact: true }).click();
      await save.waitFor({ state: 'detached' });
    }

    await compose(category, true);
    await save.getByLabel('뷰 이름', { exact: true }).fill(name);
    await save.getByRole('button', { name: '변경 검토', exact: true }).click();
    const sql = save.getByLabel('적용할 SQL', { exact: true });
    assert.match(await sql.innerText(), /LEFT JOIN[\s\S]*WHERE t2\."category" = '부서 ''특별''; 기록'[\s\S]*HAVING COUNT\(t2\."id"\) >= 1[\s\S]*ORDER BY COUNT\(t2\."id"\) DESC/);
    if (process.env.STACKPORT_TEST_SCREENSHOT) {
      await save.screenshot({ path: path.join(root, 'sqlite-view-review.png') });
    }
    assert.equal(source.prepare('SELECT count(*) AS n FROM sqlite_schema WHERE name = ?').get(name).n, 0);
    await save.getByRole('button', { name: '저장 대상으로 돌아가기', exact: true }).click();
    assert.equal(await save.getByLabel(':where_1 값', { exact: true }).inputValue(), category);
    await save.getByRole('button', { name: '변경 검토', exact: true }).click();
    await confirm('before-create.sqlite');
    assert.equal(snapshot('before-create.sqlite', db => db.prepare('SELECT count(*) AS n FROM sqlite_schema WHERE name = ?').get(name).n), 0);
    assert.deepEqual(Object.values(source.prepare(`SELECT * FROM ${quoted}`).get()), ['영업', 2]);

    source.exec(`CREATE TRIGGER z_view_note INSTEAD OF INSERT ON ${quoted} BEGIN INSERT INTO view_notes VALUES ('Z'); END;
      CREATE TRIGGER a_view_note INSTEAD OF INSERT ON ${quoted} BEGIN INSERT INTO view_notes VALUES ('A'); END;
      CREATE VIEW view_rollup AS SELECT team, n FROM ${quoted};`);
    const triggerSql = db => db.prepare("SELECT sql FROM sqlite_schema WHERE type = 'trigger' AND tbl_name = ? ORDER BY rowid").all(name).map(row => row.sql);
    const triggers = triggerSql(source);
    await assert.rejects(plan('SELECT n, team FROM view_rollup', true), /열 이름과 순서/);
    const cycle = await plan('SELECT team, n FROM view_rollup', true);
    await assert.rejects(applyPlan(cycle, 'cycle-before.sqlite'), /대상 변경을 되돌렸습니다/);
    assert.deepEqual(triggerSql(source), triggers);
    assert.deepEqual(Object.values(source.prepare('SELECT * FROM view_rollup').get()), ['영업', 2]);

    await compose('다른 주문');
    await save.getByLabel('저장 방식').selectOption('replace');
    await save.getByLabel('변경할 뷰').selectOption(name);
    await save.getByRole('button', { name: '변경 검토', exact: true }).click();
    assert.match(await sql.innerText(), /DROP VIEW[\s\S]*CREATE VIEW[\s\S]*CREATE TRIGGER z_view_note[\s\S]*CREATE TRIGGER a_view_note/);
    await confirm('before-replace.sqlite');
    assert.deepEqual(Object.values(source.prepare('SELECT * FROM view_rollup').get()), ['기획', 1]);
    assert.equal(snapshot('before-replace.sqlite', db => scalarOn(db, 'SELECT n FROM view_rollup')), 2);
    assert.deepEqual(triggerSql(source), triggers);
    source.exec(`INSERT INTO ${quoted} VALUES ('테스트', 1);`);
    assert.deepEqual(source.prepare('SELECT note FROM view_notes ORDER BY rowid').all().map(row => row.note), ['A', 'Z']);
    const audit = (await command('list_audit_events', {})).events.filter(event => event.operation === 'sqlite.view.save' && event.outcome === 'succeeded');
    assert.equal(audit.length, 2);
    assert.ok(audit.every(event => event.object_name === name && event.policy === 'sqlite-reviewed-schema-sync-with-backup'));
    assert.doesNotMatch(JSON.stringify(audit), /특별|다른 주문/);
    assert.deepEqual(errors, []);
    console.log('SQLite view designer passed (joins, persisted typed conditions, backups, review guards, trigger preservation and rollback).');
  } finally { source.close(); }
}

async function verifySqliteObjectSearch(page, errors) {
  const fixture = [
    'CREATE TABLE "제조%_기록" ("상품코드" TEXT /* 보관 대상 */, quantity INTEGER, balance INTEGER GENERATED ALWAYS AS (quantity * 2));',
    "CREATE TABLE literal_lookalike (label TEXT DEFAULT '/* 보관 대상 */');",
    'CREATE VIEW "기록 보기" AS SELECT "상품코드" AS "조회코드" FROM "제조%_기록";',
    'CREATE VIEW unresolved_view AS SELECT missing_value FROM missing_table;',
    "INSERT INTO \"제조%_기록\"(\"상품코드\", quantity) VALUES ('search sample', 3);",
    ...Array.from({ length: 101 }, (_, index) => `CREATE TABLE search_page_${String(index).padStart(3, '0')} (x INTEGER);`),
  ].join('\n');
  execFileSync(python, ['-c', 'import sqlite3,sys; db=sqlite3.connect(sys.argv[1]); db.executescript(sys.argv[2]); db.close()', database, fixture]);
  const command = (name, args) => page.evaluate(({ name, args }) => window.__TAURI_INTERNALS__.invoke(name, args), { name, args });
  await page.waitForFunction(() => typeof window.__TAURI_INTERNALS__?.invoke === 'function');
  const project = await command('create_project', { name: 'SQLite 객체 검색 검증' });
  const profile = await command('create_sqlite_profile', { projectId: project.id, name: '검색 픽스처', path: database, environment: 'DEV' });
  await assert.rejects(command('sqlite_search_objects', { id: profile.id, input: {
    schema: 'temp', field: 'name', term: 'people', kind: null, page: 0,
  } }), /검색 범위/);
  await page.reload();
  await page.getByLabel('프로젝트', { exact: true }).selectOption(project.id);
  await page.getByRole('button', { name: '검색 픽스처 DEV', exact: true }).click();
  const workspace = page.getByRole('tabpanel', { name: '검색 픽스처', exact: true });
  const trigger = workspace.getByRole('button', { name: '객체 검색', exact: true });
  const dialog = page.getByRole('dialog', { name: 'SQLite 객체 검색', exact: true });
  const term = dialog.getByRole('searchbox', { name: '검색어', exact: true });
  const kind = dialog.getByLabel('객체 종류');
  const matches = dialog.getByRole('list', { name: '일치하는 객체', exact: true });
  const item = (name, kind = '테이블') => matches.getByRole('button', { name: `main.${name} ${kind}`, exact: true });
  const noMatches = dialog.getByText('검색 조건에 맞는 객체가 없습니다.', { exact: true });
  const lookup = async (text, field = 'name') => {
    await dialog.getByLabel('검색 기준').selectOption(field);
    await term.fill(text);
    await term.press('Enter');
  };
  const close = async () => {
    await dialog.getByRole('button', { name: '닫기', exact: true }).press('Escape');
    await dialog.waitFor({ state: 'hidden' });
    assert.equal(await trigger.evaluate(node => node === document.activeElement), true);
  };

  await trigger.click();
  assert.equal(await term.evaluate(node => node === document.activeElement), true);
  await dialog.getByText('현재 데이터베이스 · 검색 픽스처', { exact: true }).waitFor();
  await kind.selectOption('view');
  await lookup('');
  await item('기록 보기', '뷰').waitFor();
  assert.equal(await matches.getByRole('button').count(), 2);
  await kind.selectOption('');
  await lookup('%_기록');
  await item('제조%_기록').click();
  await workspace.getByRole('cell', { name: 'search sample', exact: true }).waitFor();
  assert.equal(await workspace.locator('summary').filter({ hasText: '제조%_기록 구조' }).evaluate(node => node === document.activeElement), true);

  await trigger.click();
  await lookup('조회코드', 'column');
  await dialog.getByText('열 정보를 읽을 수 없는 객체가 있습니다.', { exact: true }).waitFor();
  await item('기록 보기', '뷰').click();
  await workspace.getByRole('table', { name: '기록 보기 열 구조', exact: true }).getByText('조회코드', { exact: true }).waitFor();

  await trigger.click();
  await lookup('BALANCE', 'column');
  await item('제조%_기록').waitFor();
  await lookup('보관 대상', 'comment');
  await item('제조%_기록').waitFor();
  assert.equal(await matches.getByRole('button').count(), 1);
  await lookup('보관 대상', 'definition');
  await item('literal_lookalike').waitFor();
  assert.equal(await matches.getByRole('button').count(), 2);
  await item('제조%_기록').click();
  const ddl = workspace.locator('pre[aria-label="생성 SQL"]');
  await ddl.waitFor();
  assert.match(await ddl.innerText(), /\/\* 보관 대상 \*\//);
  assert.equal(await ddl.evaluate(node => node === document.activeElement), true);

  await trigger.click();
  await lookup('missing_table', 'definition');
  await item('unresolved_view', '뷰').click();
  await ddl.waitFor();
  assert.match(await ddl.innerText(), /CREATE VIEW unresolved_view AS SELECT missing_value FROM missing_table/);

  await trigger.click();
  await lookup('search_page_');
  await item('search_page_099').waitFor();
  assert.equal(await matches.getByRole('button').count(), 100);
  await dialog.getByRole('button', { name: '다음 검색 결과 페이지' }).click();
  await item('search_page_100').waitFor();
  assert.equal(await matches.getByRole('button').count(), 1);
  await lookup('not_present');
  await noMatches.waitFor();
  await close();
  assert.deepEqual(errors, []);
  console.log('SQLite Windows object search passed (literal names, types, generated columns, comments, definitions, broken views, paging and focus).');
}

async function verifySqliteFileExecution(page, errors) {
  const command = (name, args) => page.evaluate(({ name, args }) => window.__TAURI_INTERNALS__.invoke(name, args), { name, args });
  mutateFixture('CREATE TABLE baseline(id INTEGER PRIMARY KEY, value TEXT)');
  const dir = path.dirname(database);
  const file = path.join(dir, 'SQLite 내보낸 파일.sql');
  const donor = path.join(dir, 'dump-donor.sqlite');
  const script = [
    'import sqlite3,sys',
    'db=sqlite3.connect(sys.argv[1])',
    'db.executescript("CREATE TABLE z_parents(id INTEGER PRIMARY KEY, note TEXT); CREATE TABLE a_children(id INTEGER PRIMARY KEY, parent INTEGER REFERENCES z_parents(id)); CREATE TRIGGER copy_action AFTER INSERT ON z_parents BEGIN UPDATE z_parents SET note=NEW.note || \';done\' WHERE id=NEW.id; END; INSERT INTO a_children VALUES(1, 7);")',
    'db.execute("INSERT INTO z_parents (id,note) VALUES (7,?)", ("한글"*400000,))',
    'db.commit()',
    'with open(sys.argv[2],"w",encoding="utf-8-sig",newline="") as f:',
    '  f.write("PRAGMA foreign_keys=OFF;\\r\\n")',
    '  for line in db.iterdump(): f.write(line+"\\r\\n")',
  ].join('\n');
  execFileSync(python, ['-c', script, donor, file]);
  assert.ok(fs.statSync(file).size > 2 * 1024 * 1024);
  const dump = fs.readFileSync(file, 'utf8');
  const children = dump.indexOf('INSERT INTO "a_children"');
  assert.ok(children >= 0 && children < dump.indexOf('CREATE TABLE z_parents'));

  const project = await command('create_project', { name: 'SQL 파일 검증' });
  const profile = await command('create_sqlite_profile', { projectId: project.id, name: '파일 대상', path: database, environment: 'PROD' });
  await page.reload();
  await page.getByLabel('프로젝트', { exact: true }).selectOption(project.id);
  await page.getByRole('button', { name: '파일 대상 PROD', exact: true }).click();
  const editor = page.getByRole('button', { name: 'SQL 편집기', exact: true });
  await editor.waitFor();
  if (await editor.getAttribute('aria-expanded') === 'false') await editor.click();
  const launch = page.getByRole('button', { name: 'SQL 파일 실행', exact: true });
  const dialog = page.getByRole('dialog', { name: 'SQLite SQL 파일 실행', exact: true });
  const approve = dialog.getByLabel('대상 데이터베이스와 신뢰할 수 있는 SQL 파일을 확인했습니다.', { exact: true });
  const prod = dialog.getByLabel('운영 확인 문구 PROD');
  const input = dialog.getByLabel('실행할 SQL 파일', { exact: true });
  const execute = dialog.getByRole('button', { name: '파일 실행', exact: true });
  const close = () => dialog.getByRole('button', { name: '닫기', exact: true }).last().click();
  async function submit() {
    await input.fill(file);
    assert.equal(await execute.isDisabled(), true);
    await approve.check();
    assert.equal(await execute.isDisabled(), true);
    await prod.fill('PROD');
    await execute.click();
  }
  async function waitSuccess() {
    const success = dialog.getByText('SQL 파일 실행 완료', { exact: true });
    const failure = dialog.getByRole('alert');
    await success.or(failure).first().waitFor();
    if (await failure.count()) assert.fail(await dialog.locator('form').innerText());
  }
  const rollback = () => dialog.getByText(/^SQLite에서 ROLLBACK을 확인했습니다/).waitFor();

  await launch.click();
  await submit();
  await waitSuccess();
  assert.equal(scalar('SELECT length(note) FROM z_parents WHERE id=7'), '800005');
  assert.equal(scalar('SELECT parent FROM a_children WHERE id=1'), '7');
  assert.equal(scalar("SELECT count(*) FROM sqlite_schema WHERE type='trigger' AND name='copy_action'"), '1');
  await close();
  await page.getByRole('button', { name: 'z_parents', exact: true }).waitFor();

  fs.writeFileSync(file, "INSERT INTO baseline VALUES(1,'before error');\nINSERT INTO missing VALUES (2);\n");
  await launch.click();
  await submit();
  await rollback();
  await dialog.getByText(/2행.*missing/).waitFor();
  assert.equal(scalar('SELECT count(*) FROM baseline'), '0');
  await dialog.getByRole('button', { name: '다시 실행 검토', exact: true }).click();
  assert.equal(await approve.isChecked(), false);
  assert.equal(await prod.inputValue(), '');
  fs.writeFileSync(file, "INSERT INTO baseline VALUES(1,'retry');");
  await submit();
  await waitSuccess();
  assert.equal(scalar('SELECT value FROM baseline WHERE id=1'), 'retry');
  await close();

  const other = path.join(dir, 'blocked.sqlite').replaceAll("'", "''");
  const attempts = [
    ["INSERT INTO baseline VALUES(2,'before attach');\nATTACH DATABASE '" + other + "' AS other;", /허용한 문장/],
    ["INSERT INTO baseline VALUES(2,'before commit');\nCOMMIT;", /허용한 문장/],
    ["PRAGMA foreign_keys=OFF;\nBEGIN TRANSACTION;\nINSERT INTO a_children VALUES (2, 999);\nCOMMIT;", /외래 키 검증/],
    ["BEGIN TRANSACTION;\nINSERT INTO baseline VALUES(2,'before absent commit');", /BEGIN 및 COMMIT/],
  ];
  for (const [text, reason] of attempts) {
    fs.writeFileSync(file, text);
    await launch.click();
    await submit();
    await rollback();
    await dialog.getByText(reason).waitFor();
    assert.equal(scalar('SELECT count(*) FROM baseline'), '1');
    await close();
  }
  assert.equal(fs.existsSync(other), false);
  assert.equal(scalar('SELECT count(*) FROM a_children'), '1');

  fs.writeFileSync(file, "INSERT INTO baseline VALUES(2,'stop');\nWITH RECURSIVE nums(x) AS(SELECT 1 UNION ALL SELECT x+1 FROM nums WHERE x<1000000000) SELECT sum(x) FROM nums;");
  await launch.click();
  const inspect = dialog.getByRole('button', { name: '작업 현황', exact: true });
  assert.equal(await inspect.count(), 0);
  await submit();
  await dialog.getByRole('progressbar', { name: 'SQL 파일 읽기 진행률' }).waitFor();
  for (let attempt = 0; attempt < 100 && !fs.existsSync(database + '-journal'); attempt++) {
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.equal(fs.existsSync(database + '-journal'), true, 'The native write transaction should be open before cancellation.');
  await inspect.click();
  const operations = page.getByRole('dialog', { name: '작업 현황', exact: true });
  const row = operations.locator('div.operations-db-row').filter({ hasText: '파일 대상' });
  await row.getByText('쿼리 실행 중', { exact: true }).waitFor();
  assert.equal(await row.getByRole('button').count(), 0, 'The nested overview must not switch databases.');
  assert.doesNotMatch(await operations.innerHTML(), /SQLite 내보낸 파일|WITH RECURSIVE|baseline/);
  await page.keyboard.press('Escape');
  await operations.waitFor({ state: 'detached' });
  await dialog.getByRole('progressbar', { name: 'SQL 파일 읽기 진행률' }).waitFor();
  assert.equal(fs.existsSync(database + '-journal'), true);
  await dialog.getByRole('button', { name: '실행 중단', exact: true }).click();
  await rollback();
  assert.equal(await inspect.count(), 0);
  assert.equal(scalar('SELECT count(*) FROM baseline'), '1');
  await close();
  await page.locator('#workspace-status').getByRole('button', { name: '작업 현황', exact: true }).click();
  await row.getByText('로컬 파일', { exact: true }).waitFor();
  await page.keyboard.press('Escape');
  await operations.waitFor({ state: 'detached' });

  const token = await command('prepare_query');
  await assert.rejects(command('run_query', { token, profileId: profile.id, sql: "INSERT INTO baseline VALUES(2,'editor');", page: 0 }));
  assert.equal(scalar('SELECT count(*) FROM baseline'), '1');

  fs.writeFileSync(file, 'SELECT 1;');
  const metadata = path.join(process.env.STACKPORT_DATA_DIR, 'workspace.sqlite');
  const alias = path.join(dir, 'workspace-as-target.sqlite');
  fs.linkSync(metadata, alias);
  const guarded = await command('create_sqlite_profile', { projectId: project.id, name: '메타데이터 검증', path: alias, environment: 'DEV' });
  const refused = await page.evaluate(async input => {
    const ipc = window.__TAURI_INTERNALS__;
    const channel = ipc.transformCallback(() => {}, false);
    try {
      return await ipc.invoke('execute_sqlite_sql_file', { input, token: await ipc.invoke('prepare_query'), progress: `__CHANNEL__:${channel}` });
    } finally { ipc.unregisterCallback(channel); }
  }, { profile: guarded, path: file, confirmed: true, confirmation: '' });
  assert.equal(refused.transaction, 'not_started');
  assert.match(refused.error.message, /작업 공간 메타데이터/);
  const { events } = await command('list_audit_events', { before: null });
  assert.ok(events.some(event => event.operation === 'sqlite.sql.file' && event.outcome === 'succeeded'));
  assert.ok(events.some(event => event.operation === 'sqlite.sql.file.cancel' && event.outcome === 'failed'));
  assert.doesNotMatch(JSON.stringify(events), /SQLite 내보낸 파일|before attach|before absent commit/);
  assert.deepEqual(errors, []);
  console.log('SQLite large SQL dump, foreign-key order and validation, trigger, progress, cancellation, rollback and retry passed.');
}

async function verifyDatabaseExplorer(page) {
  await page.getByRole('button', { name: '새 프로젝트', exact: true }).click();
  const project = page.getByRole('dialog', { name: '새 프로젝트', exact: true });
  await project.getByLabel('이름', { exact: true }).fill('DB 탐색기 검증');
  await project.getByRole('button', { name: '저장', exact: true }).click();
  const explorer = page.getByRole('complementary', { name: '작업 공간 탐색기', exact: true });
  await explorer.getByText('저장된 데이터베이스 연결이 없습니다.', { exact: true }).waitFor();
  const group = explorer.getByRole('button', { name: '데이터베이스 연결 목록', exact: true });
  assert.equal(await page.getByRole('button', { name: '데이터베이스', exact: true }).count(), 1);
  assert.equal(await group.getAttribute('aria-description'), '연결 0개');
  await page.locator('#workspace-panes').getByRole('button', { name: '데이터베이스 연결 추가', exact: true }).click();
  const picker = page.getByRole('dialog', { name: '데이터베이스 연결 추가', exact: true });
  for (const engine of ['SQLite', 'PostgreSQL', 'MySQL · MariaDB', 'MongoDB', 'Redis', 'SQL Server', 'Oracle Database', 'Snowflake']) {
    await picker.getByRole('button', { name: engine, exact: true }).waitFor();
  }
  await page.keyboard.press('Escape');
  await picker.waitFor({ state: 'detached' });

  for (const [engine, dialog, name] of [
    ['SQLite', 'SQLite 연결 추가', '연결 20'],
    ['PostgreSQL', 'PostgreSQL 연결 추가', '연결 4'],
    ['MySQL · MariaDB', 'MySQL 계열 연결 추가', '연결 11'],
    ['MongoDB', 'MongoDB 연결 추가', '연결 3'],
    ['Redis', 'Redis 연결 추가', '연결 2'],
    ['SQL Server', 'SQL Server 연결 추가', '연결 5'],
    ['Oracle Database', 'Oracle Database 연결 추가', '연결 6'],
    ['Snowflake', 'Snowflake 연결 추가', '연결 7'],
  ]) {
    await chooseDatabase(page, engine);
    const form = page.getByRole('dialog', { name: dialog, exact: true });
    if (engine === 'SQLite') {
      await form.getByLabel('이름', { exact: true }).fill(name);
      await form.getByLabel('SQLite 파일 경로').fill(database);
    } else if (engine === 'MongoDB') {
      await form.getByLabel('연결 이름').fill(name);
      await form.getByLabel('MongoDB 연결 주소').fill('mongodb://localhost:27017');
    } else if (engine === 'Snowflake') {
      await form.getByLabel('연결 이름').fill(name);
      await form.getByLabel('계정 식별자 또는 호스트').fill('stackport-test-account');
      await form.getByLabel('데이터베이스 이름').fill('TEST_DB');
      await form.getByLabel('웨어하우스 (선택)').fill('TEST_WH');
      await form.getByLabel('역할 (선택)').fill('VIEWER');
      await form.getByLabel('환경').selectOption('PROD');
    } else {
      await form.getByLabel('연결 이름').fill(name);
      await form.getByLabel('호스트 이름 또는 IP').fill('localhost');
      if (engine === 'PostgreSQL') await form.getByLabel('데이터베이스 이름').fill('postgres');
      if (engine === 'Oracle Database') await form.getByLabel('서비스 이름', { exact: true }).fill('FREEPDB1');
      if (engine === 'SQL Server') await form.getByLabel('로그인 이름').fill('fixture');
      else if (engine !== 'Redis') await form.getByLabel('사용자 이름').fill('fixture');
    }
    await form.getByRole('button', { name: '저장', exact: true }).click();
    await form.waitFor({ state: 'detached' });
  }
  const rows = explorer.locator('#explorer-databases .profile-row');
  await rows.nth(7).waitFor();
  assert.equal(await group.getAttribute('aria-description'), '연결 8개');
  assert.deepEqual(await rows.locator('strong').allTextContents(), ['연결 2', '연결 3', '연결 4', '연결 5', '연결 6', '연결 7', '연결 11', '연결 20']);
  assert.deepEqual(await rows.locator('.explorer-profile-engine').allTextContents(), ['Redis', 'MongoDB', 'PostgreSQL', 'SQL Server', 'Oracle Database', 'Snowflake', 'MySQL · MariaDB', 'SQLite']);
  await group.click();
  await rows.first().waitFor({ state: 'hidden' });
  const search = explorer.getByRole('searchbox', { name: '탐색기 검색', exact: true });
  await search.fill('mariadb');
  await rows.first().waitFor();
  assert.deepEqual(await rows.locator('strong').allTextContents(), ['연결 11']);
  await search.press('Escape');
  assert.equal(await group.getAttribute('aria-expanded'), 'false');
  await group.click();
  await rows.nth(7).waitFor();
  await explorer.getByRole('button', { name: 'SQL Server 연결 5 열기', exact: true }).click();
  const sqlServer = page.getByRole('region', { name: 'SQL Server 작업 공간', exact: true });
  await sqlServer.getByRole('button', { name: 'SQL Server 연결', exact: true }).click();
  const login = page.getByRole('dialog', { name: 'SQL Server 연결', exact: true });
  await login.getByLabel('SQL Server 암호').waitFor();
  await login.getByRole('button', { name: '취소', exact: true }).click();
  await login.waitFor({ state: 'detached' });

  await search.fill('test_wh');
  await rows.first().waitFor();
  assert.deepEqual(await rows.locator('strong').allTextContents(), ['연결 7']);
  await search.press('Escape');
  await explorer.getByRole('button', { name: 'Snowflake 연결 7 열기', exact: true }).click();
  const snowflake = page.getByRole('region', { name: 'Snowflake 작업 공간', exact: true });
  await snowflake.getByText(/stackport-test-account\.snowflakecomputing\.com \/ TEST_DB/).waitFor();
  await snowflake.getByRole('button', { name: 'Snowflake 연결', exact: true }).click();
  const tokenDialog = page.getByRole('dialog', { name: 'Snowflake 연결', exact: true });
  const token = tokenDialog.getByLabel('Snowflake 액세스 토큰 (PAT)', { exact: true });
  assert.equal(await token.getAttribute('type'), 'password');
  await token.fill('synthetic-token-never-submitted');
  assert.equal(await tokenDialog.getByRole('button', { name: '연결', exact: true }).isDisabled(), true);
  await page.keyboard.press('Escape');
  await tokenDialog.waitFor({ state: 'detached' });
  await explorer.getByRole('button', { name: '연결 7 Snowflake 연결 수정', exact: true }).click();
  const edit = page.getByRole('dialog', { name: 'Snowflake 연결 수정', exact: true });
  await edit.getByLabel('인증 방식', { exact: true }).selectOption('oauth');
  await edit.getByRole('button', { name: '저장', exact: true }).click();
  await edit.waitFor({ state: 'detached' });
  await snowflake.getByRole('button', { name: 'Snowflake 연결', exact: true }).click();
  assert.equal(await tokenDialog.getByLabel('Snowflake OAuth 액세스 토큰').inputValue(), '');
  await tokenDialog.getByRole('button', { name: '취소', exact: true }).click();
  await tokenDialog.waitFor({ state: 'detached' });

  await verifyProfileDuplication(page, explorer);
  await verifyDatabaseExchange(page, explorer);
}

async function verifyProfileDuplication(page, explorer) {
  const rows = explorer.locator('#explorer-databases .profile-row');
  const active = rows.filter({ hasText: '연결 20' });
  await active.click();
  await active.and(explorer.locator('[aria-current="true"]')).waitFor();
  const projectId = await page.getByRole('combobox', { name: '프로젝트', exact: true }).inputValue();
  const list = command => page.evaluate(
    ({ command, projectId }) => window.__TAURI_INTERNALS__.invoke(command, { projectId }), { command, projectId },
  );

  const cases = [
    ['SQLite', 'SQLite', '연결 20', 'list_profiles', '이름'],
    ['PostgreSQL', 'PostgreSQL', '연결 4', 'list_postgres_profiles', '연결 이름'],
    ['MySQL · MariaDB', 'MySQL 계열', '연결 11', 'list_mysql_profiles', '연결 이름'],
    ['MongoDB', 'MongoDB', '연결 3', 'list_mongo_profiles', '연결 이름'],
    ['Redis', 'Redis', '연결 2', 'list_redis_profiles', '연결 이름'],
    ['SQL Server', 'SQL Server', '연결 5', 'list_sql_server_profiles', '연결 이름'],
    ['Oracle Database', 'Oracle Database', '연결 6', 'list_oracle_profiles', '연결 이름'],
    ['Snowflake', 'Snowflake', '연결 7', 'list_snowflake_profiles', '연결 이름'],
  ];
  for (const [engine, title, name, command, field] of cases) {
    const button = explorer.getByRole('button', { name: name + ' ' + engine + ' 연결 복제', exact: true });
    const dialog = page.getByRole('dialog', { name: title + ' 연결 복제', exact: true });
    const nameInput = dialog.getByRole('textbox', { name: field, exact: true });
    const before = (await list(command)).find(item => (item.settings ?? item).name === name);
    await button.click();
    assert.equal(await nameInput.inputValue(), name + ' 복사본');
    if (engine === 'SQLite') assert.equal(await dialog.getByRole('textbox', { name: /SQLite 파일 경로/ }).inputValue(), before.path);
    if (engine === 'Snowflake') {
      assert.equal(await dialog.getByLabel('인증 방식', { exact: true }).inputValue(), 'oauth');
      await dialog.getByRole('button', { name: '취소', exact: true }).click();
      await dialog.waitFor({ state: 'detached' });
      assert.deepEqual(await list(command), [before]);
      await button.click();
    }
    const copyName = title + ' 사본';
    await nameInput.fill(copyName);
    await dialog.getByRole('combobox', { name: /환경/ }).selectOption('STAGING');
    await dialog.getByRole('button', { name: '복제', exact: true }).click();
    await dialog.waitFor({ state: 'detached' });
    await rows.getByText(copyName, { exact: true }).waitFor();
    const saved = await list(command);
    const original = saved.find(item => item.id === before.id);
    const copy = saved.find(item => (item.settings ?? item).name === copyName);
    assert.deepEqual(original, before);
    assert.notEqual(copy.id, original.id);
    if (copy.settings) {
      assert.equal(copy.revision, 1);
      assert.deepEqual(copy.settings, { ...original.settings, name: copyName, environment: 'STAGING' });
    } else {
      assert.equal(copy.path, original.path);
      assert.equal(copy.environment, 'STAGING');
    }
    assert.equal(await active.getAttribute('aria-current'), 'true');
  }

  await explorer.getByRole('button', { name: 'SSH 연결 추가', exact: true }).click();
  const add = page.getByRole('dialog', { name: 'SSH 연결 추가', exact: true });
  await add.getByLabel('연결 이름').fill('SSH 원본');
  await add.getByLabel('호스트 또는 IP').fill('admin.example.test');
  await add.getByLabel('포트').fill('2222');
  await add.getByLabel('사용자 이름').fill('operator');
  await add.getByRole('combobox', { name: /환경/ }).selectOption('PROD');
  await add.getByRole('button', { name: '저장', exact: true }).click();
  await add.waitFor({ state: 'detached' });
  const before = (await list('list_ssh_profiles')).find(item => item.name === 'SSH 원본');
  await explorer.getByRole('button', { name: 'SSH 원본 SSH 연결 복제', exact: true }).click();
  const ssh = page.getByRole('dialog', { name: 'SSH 연결 복제', exact: true });
  assert.equal(await ssh.getByLabel('연결 이름').inputValue(), 'SSH 원본 복사본');
  assert.equal(await ssh.getByRole('combobox', { name: /환경/ }).inputValue(), 'PROD');
  await ssh.getByLabel('사용자 이름').fill('reader');
  await ssh.getByRole('button', { name: '복제', exact: true }).click();
  await ssh.waitFor({ state: 'detached' });
  await explorer.getByRole('button', { name: 'SSH SSH 원본 복사본 연결', exact: true }).waitFor();
  const saved = await list('list_ssh_profiles');
  const copy = saved.find(item => item.name === 'SSH 원본 복사본');
  assert.notEqual(copy.id, before.id);
  assert.deepEqual(saved.find(item => item.id === before.id), before);
  assert.deepEqual(copy, { ...before, id: copy.id, revision: 1, name: 'SSH 원본 복사본', username: 'reader' });
}

async function verifyDatabaseExchange(page, explorer) {
  const jsonPath = path.join(path.dirname(database), 'selected-database-connections.json');
  await explorer.getByRole('button', { name: '데이터베이스 연결 내보내기', exact: true }).click();
  const exportDialog = page.getByRole('dialog', { name: '데이터베이스 연결 내보내기', exact: true });
  await exportDialog.getByRole('textbox', { name: '새 JSON 파일 경로', exact: true }).fill(jsonPath);
  for (const name of ['연결 4', '연결 7', '연결 20']) {
    await exportDialog.getByRole('checkbox', { name: new RegExp(name) }).check();
  }
  await exportDialog.getByRole('button', { name: '선택한 연결 내보내기', exact: true }).click();
  await exportDialog.getByRole('status').getByText('데이터베이스 연결 3개를 내보냈습니다.').waitFor();
  const document = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
  assert.equal(document.format, 'stackport.database-profiles');
  assert.equal(document.version, 1);
  assert.deepEqual(document.profiles.map(item => item.connection.engine).sort(), ['postgres', 'snowflake', 'sqlite']);
  const sqlite = document.profiles.find(item => item.connection.engine === 'sqlite');
  assert.equal(sqlite.connection.settings.file_name, path.basename(database));
  assert.equal(sqlite.connection.settings.path, undefined);
  const snowflake = document.profiles.find(item => item.connection.engine === 'snowflake');
  assert.equal(snowflake.connection.settings.auth, 'oauth');
  assert.equal(snowflake.connection.settings.token, undefined);
  await exportDialog.getByRole('button', { name: '완료', exact: true }).click();
  await exportDialog.waitFor({ state: 'detached' });

  await page.getByRole('button', { name: '새 프로젝트', exact: true }).click();
  await page.getByLabel('이름', { exact: true }).fill('DB 연결 가져오기 검증');
  await page.getByRole('button', { name: '저장', exact: true }).click();
  await explorer.getByText('저장된 데이터베이스 연결이 없습니다.', { exact: true }).waitFor();
  await explorer.getByRole('button', { name: '데이터베이스 연결 가져오기', exact: true }).click();
  const importDialog = page.getByRole('dialog', { name: '데이터베이스 연결 가져오기', exact: true });
  await importDialog.getByRole('textbox', { name: '가져올 JSON 파일 경로', exact: true }).fill(jsonPath);
  await importDialog.getByRole('button', { name: '파일 확인', exact: true }).click();
  await importDialog.getByRole('checkbox', { name: /연결 7/ }).check();
  await importDialog.getByRole('checkbox', { name: /연결 20/ }).check();
  const fileSettings = importDialog.getByRole('group', { name: '연결 20 가져오기 설정', exact: true });
  const sqlitePath = fileSettings.getByRole('textbox', { name: 'SQLite 파일 경로', exact: true });
  assert.equal(await sqlitePath.inputValue(), '');
  await fileSettings.getByLabel('연결 이름', { exact: true }).fill('옮긴 SQLite');
  await sqlitePath.fill(database);
  await importDialog.getByRole('button', { name: '선택한 연결 가져오기', exact: true }).click();
  await importDialog.getByRole('status').getByText('데이터베이스 연결 2개를 가져왔습니다.').waitFor();
  await importDialog.getByRole('button', { name: '완료', exact: true }).click();
  const profiles = explorer.locator('#explorer-databases .profile-row');
  await profiles.nth(1).waitFor();
  assert.deepEqual((await profiles.locator('strong').allTextContents()).sort(), ['연결 7', '옮긴 SQLite']);
  assert.equal(await explorer.getByRole('button', { name: '데이터베이스 연결 목록', exact: true }).getAttribute('aria-description'), '연결 2개');
}

main().catch(error => { console.error(error); process.exit(1); });
