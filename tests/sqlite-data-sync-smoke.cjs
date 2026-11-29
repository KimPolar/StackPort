/* Run only against an isolated Windows StackPort process and test workspace. */
const { chromium } = require(process.env.STACKPORT_PLAYWRIGHT_PATH || 'playwright');
const { DatabaseSync } = require('node:sqlite');
const assert = require('node:assert/strict');
const path = require('node:path');

const ddl = "CREATE TABLE inventory (id INTEGER PRIMARY KEY, scope TEXT, name TEXT, payload BLOB, local TEXT DEFAULT '대상 기본값');";

function createDatabase(file, statements) {
  const connection = new DatabaseSync(file);
  try { connection.exec(ddl + statements); }
  finally { connection.close(); }
}

function executeSql(file, sql) {
  const connection = new DatabaseSync(file);
  try { connection.exec(sql); }
  finally { connection.close(); }
}

function rows(file) {
  const connection = new DatabaseSync(file, { readOnly: true });
  try {
    assert.equal(connection.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    return connection.prepare('SELECT id,scope,name,hex(payload) AS payload,local FROM inventory ORDER BY id')
      .all().map(row => [row.id, row.scope, row.name, row.payload, row.local]);
  } finally { connection.close(); }
}

async function setScope(dialog, label) {
  const filter = dialog.locator('.table-query-controls').filter({ hasText: label });
  await filter.locator('summary').click();
  await filter.getByRole('button', { name: '조건 추가', exact: true }).click();
  await filter.getByLabel('필터 1 열', { exact: true }).selectOption('scope');
  await filter.getByLabel('필터 1 값', { exact: true }).fill('active');
  await filter.getByRole('button', { name: '범위 조건 적용', exact: true }).click();
  await filter.locator('summary').getByText('적용 1개', { exact: true }).waitFor();
  await filter.locator('summary').click();
}

async function main() {
  const root = process.env.STACKPORT_TEST_ROOT;
  assert.ok(root && path.isAbsolute(root));
  const source = path.join(root, 'source.sqlite');
  const target = path.join(root, 'target.sqlite');
  const backup = path.join(root, '동기화 사전 백업.sqlite');
  createDatabase(source, "INSERT INTO inventory VALUES (1,'active','새 서울',x'00ff','기준 비공개')," +
    "(2,'active','신규 주문',x'11','기준 비공개'),(4,'archived','기준 범위 밖',NULL,'기준 비공개')," +
    "(5,'active',NULL,NULL,'기준 비공개'),(6,'archived','기준 외부',NULL,'기준 비공개');");
  createDatabase(target, "INSERT INTO inventory VALUES (1,'active','이전 서울',x'aa','대상 전용')," +
    "(3,'active','삭제 전 행',NULL,'대상 전용'),(4,'active','변경 보호',NULL,'대상 전용')," +
    "(5,'active',NULL,NULL,'대상 전용'),(6,'archived','대상 외부',NULL,'대상 전용');");

  const browser = await chromium.connectOverCDP(process.env.STACKPORT_CDP_URL || 'http://127.0.0.1:9331');
  try {
    const page = browser.contexts()[0].pages()[0];
    const pageErrors = [];
    page.on('pageerror', error => pageErrors.push(String(error)));
    const palette = page.getByRole('button', { name: '명령 팔레트', exact: true });
    await palette.waitFor();
    const invoke = (command, args) => page.evaluate(({ command, args }) => window.__TAURI_INTERNALS__.invoke(command, args), { command, args });
    const sourceProject = await invoke('create_project', { name: '기준 프로젝트' });
    await invoke('create_sqlite_profile', { projectId: sourceProject.id, name: '데이터 기준', path: source, environment: 'DEV' });
    await page.reload();
    await page.getByRole('button', { name: /데이터 기준 DEV/ }).click();
    const targetProject = await invoke('create_project', { name: '대상 프로젝트' });
    const targetProfile = await invoke('create_sqlite_profile', { projectId: targetProject.id, name: '데이터 대상', path: target, environment: 'PROD' });
    await page.getByRole('button', { name: '데이터 비교', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'SQLite 데이터 비교', exact: true });
    const targetSelect = dialog.getByRole('combobox', { name: '대상 연결', exact: true });
    try {
      assert.equal(await targetSelect.inputValue({ timeout: 10000 }), targetProfile.id);
    } catch (error) {
      throw new Error(await dialog.innerText(), { cause: error });
    }
    const keys = dialog.getByRole('group', { name: '행 식별 키', exact: true });
    assert.equal(await keys.getByRole('checkbox', { name: /^id/ }).isChecked(), true);
    await dialog.getByRole('group', { name: '비교할 값 열', exact: true }).getByRole('checkbox', { name: 'local', exact: true }).uncheck();
    await setScope(dialog, '기준 행 범위');
    await setScope(dialog, '대상 행 범위');
    await dialog.getByRole('button', { name: '행 비교 실행', exact: true }).click();
    const result = dialog.getByRole('region', { name: '데이터 비교 결과', exact: true });
    await result.getByText('추가 1행 · 수정 1행 · 삭제 1행 · 범위 충돌 1행', { exact: true }).waitFor();
    const samples = result.getByRole('combobox', { name: '행 차이 유형', exact: true });
    await samples.selectOption('update');
    const values = result.getByRole('table', { name: '행 값 비교', exact: true });
    await values.getByText('새 서울', { exact: true }).waitFor();
    await values.getByText('이전 서울', { exact: true }).waitFor();
    await samples.selectOption('outside_scope');
    await values.getByRole('columnheader', { name: '기준 · 범위 밖', exact: true }).waitFor();
    await values.getByText('변경 보호', { exact: true }).waitFor();

    const choices = result.getByRole('group', { name: '대상에 적용할 변경', exact: true });
    assert.equal(await choices.getByRole('checkbox', { name: '삭제 1행', exact: true }).isChecked(), false);
    for (const label of ['추가 1행', '수정 1행', '삭제 1행']) await choices.getByRole('checkbox', { name: label, exact: true }).check();
    await result.getByRole('button', { name: '변경 검토', exact: true }).click();
    const sql = await dialog.getByLabel('대상 변경 SQL', { exact: true }).textContent();
    assert.match(sql, /BEGIN IMMEDIATE;[\s\S]*DELETE FROM main\."inventory"[\s\S]*UPDATE OR ABORT[\s\S]*INSERT OR ABORT[\s\S]*COMMIT;/);
    assert.doesNotMatch(sql, /새 서울|신규 주문|변경 보호/);
    const apply = dialog.getByRole('button', { name: '백업 후 동기화', exact: true });
    await dialog.getByLabel('대상 사전 백업 경로').fill(backup);
    await dialog.getByRole('checkbox', { name: '대상 연결과 변경 건수를 확인했습니다.' }).check();
    assert.equal(await apply.isEnabled(), false);
    await dialog.getByLabel('운영 환경 확인', { exact: true }).fill('PROD');
    await apply.click();
    await dialog.getByText('추가 1행 · 수정 1행 · 삭제 1행 · 대상 범위 4행 검증', { exact: true }).waitFor();
    await result.getByText('추가 0행 · 수정 0행 · 삭제 0행 · 범위 충돌 1행', { exact: true }).waitFor();
    await dialog.getByText(/^[a-f0-9]{64}$/i).waitFor();
    assert.deepEqual(rows(target), [
      [1, 'active', '새 서울', '00FF', '대상 전용'],
      [2, 'active', '신규 주문', '11', '대상 기본값'],
      [4, 'active', '변경 보호', '', '대상 전용'],
      [5, 'active', null, '', '대상 전용'],
      [6, 'archived', '대상 외부', '', '대상 전용'],
    ]);
    assert.deepEqual(rows(backup).map(row => row[0]), [1, 3, 4, 5, 6]);
    assert.equal(rows(backup)[0][2], '이전 서울');
    assert.equal(rows(source)[0][4], '기준 비공개');
    const audit = (await invoke('list_audit_events', {})).events.filter(event => event.operation === 'sqlite.data.sync');
    assert.equal(audit.length, 2);
    assert.equal(audit.find(event => event.outcome === 'succeeded').affected_count, 3);
    assert.doesNotMatch(JSON.stringify(audit), /신규 주문|대상 전용|사전 백업\.sqlite/);
    assert.deepEqual(pageErrors, []);
    await dialog.getByRole('button', { name: '닫기', exact: true }).click();
    await dialog.waitFor({ state: 'detached' });
    await page.keyboard.press('Control+Shift+P');
    const commands = page.getByRole('combobox', { name: '명령 검색', exact: true });
    await commands.fill('SQLite 데이터 비교');
    await page.getByRole('option', { name: /SQLite 데이터 비교/, selected: true }).waitFor();
    await commands.press('Enter');
    assert.equal(await targetSelect.inputValue(), targetProfile.id);
    executeSql(source, "UPDATE inventory SET name='기준 수동 확정' WHERE id=1; UPDATE inventory SET name='기준 이전 값' WHERE id=2;" +
      "WITH RECURSIVE n(i) AS (SELECT 10 UNION ALL SELECT i+1 FROM n WHERE i<22) " +
      "INSERT INTO inventory(id,scope,name) SELECT i,'active','기준 추가 '||i FROM n;");
    executeSql(target, "UPDATE inventory SET name='대상 충돌 값' WHERE id=1; UPDATE inventory SET name='대상 우선 값' WHERE id=2;" +
      "INSERT INTO inventory(id,scope,name) VALUES (30,'active','대상 추가 30');");
    const priorSource = rows(source);
    const priorTarget = rows(target);
    await dialog.getByRole('group', { name: '비교할 값 열', exact: true }).getByRole('checkbox', { name: 'local', exact: true }).uncheck();
    await setScope(dialog, '기준 행 범위');
    await setScope(dialog, '대상 행 범위');
    await dialog.getByRole('button', { name: '행 비교 실행', exact: true }).click();
    await result.getByRole('combobox', { name: '동기화 방향', exact: true }).selectOption('both');
    await result.getByText('기준에만 13행 · 값 차이 2행 · 대상에만 1행 · 범위 충돌 1행', { exact: true }).waitFor();
    await result.getByRole('combobox', { name: '같은 키의 값이 다를 때', exact: true }).selectOption('keep_target');
    const rowDecision = result.getByRole('combobox', { name: '이 행의 처리', exact: true });
    await result.getByRole('spinbutton', { name: '이동할 행', exact: true }).fill('13');
    await result.getByRole('button', { name: '이동', exact: true }).click();
    await values.getByText('기준 추가 22', { exact: true }).waitFor();
    await rowDecision.selectOption('keep_source');
    await samples.selectOption('update');
    await values.getByText('기준 수동 확정', { exact: true }).waitFor();
    await rowDecision.selectOption('keep_source');
    await samples.selectOption('delete');
    await values.getByText('대상 추가 30', { exact: true }).waitFor();
    await rowDecision.selectOption('keep_target');
    await result.getByRole('button', { name: '변경 검토', exact: true }).click();
    const bothSql = await dialog.getByLabel('양쪽 변경 SQL', { exact: true }).textContent();
    assert.match(bothSql, /ATTACH DATABASE \? AS sync_peer;[\s\S]*UPDATE OR ABORT sync_peer\."inventory"[\s\S]*INSERT OR ABORT INTO sync_peer\."inventory"[\s\S]*UPDATE OR ABORT main\."inventory"[\s\S]*INSERT OR ABORT INTO main\."inventory"/);
    const sourceBackup = path.join(root, '기준 양방향 백업.sqlite');
    const targetBackup = path.join(root, '대상 양방향 백업.sqlite');
    await dialog.getByRole('textbox', { name: '기준 사전 백업 경로', exact: true }).fill(sourceBackup);
    await dialog.getByRole('checkbox', { name: '변경할 연결과 건수를 확인했습니다.' }).check();
    await dialog.getByLabel('운영 환경 확인', { exact: true }).fill('PROD');
    assert.equal(await apply.isEnabled(), false);
    await dialog.getByRole('textbox', { name: '대상 사전 백업 경로', exact: true }).fill(targetBackup);
    await apply.click();
    await dialog.getByText('추가 1행 · 수정 1행 · 삭제 0행 · 기준 범위 17행 검증', { exact: true }).waitFor();
    await dialog.getByText('추가 1행 · 수정 1행 · 삭제 0행 · 대상 범위 6행 검증', { exact: true }).waitFor();
    assert.equal(await result.getByRole('combobox', { name: '같은 키의 값이 다를 때', exact: true }).inputValue(), 'skip');
    assert.deepEqual(rows(sourceBackup), priorSource);
    assert.deepEqual(rows(targetBackup), priorTarget);
    const read = file => new Map(rows(file).map(row => [row[0], row[2]]));
    const left = read(source);
    const right = read(target);
    for (const [id, value] of [[1,'기준 수동 확정'],[2,'대상 우선 값'],[22,'기준 추가 22'],[30,'대상 추가 30']]) {
      assert.equal(left.get(id), value);
      assert.equal(right.get(id), value);
    }
    assert.equal(right.has(21), false);
    assert.equal(right.get(4), '변경 보호');
    assert.deepEqual(pageErrors, []);
    await dialog.getByRole('button', { name: '닫기', exact: true }).click();
    await dialog.waitFor({ state: 'detached' });
    console.log('SQLite Windows one-way and two-way data sync passed: scoped changes, row 13 selection, manual overrides, target priority, PROD, dual backup and verification.');
  } finally { await browser.close(); }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
