/* Verify the command palette against an isolated StackPort workspace. */
const assert = require('node:assert/strict');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { chromium } = require(process.env.STACKPORT_PLAYWRIGHT_PATH || 'playwright');

async function verify(page) {
  const command = (name, args) => page.evaluate(({ name, args }) => window.__TAURI_INTERNALS__.invoke(name, args), { name, args });
  await page.getByRole('button', { name: '명령 팔레트', exact: true }).waitFor();
  const project = await command('create_project', { name: '감사 검색 프로젝트' });
  const other = await command('create_project', { name: '다른 프로젝트' });
  const runtime = await command('get_runtime_info');
  const root = path.resolve(process.env.STACKPORT_TEST_ROOT);
  assert.equal(path.resolve(runtime.data_directory), path.join(root, 'workspace'));

  const timestamp = '2025-02-01T03:00:00.000Z';
  const db = new DatabaseSync(path.join(runtime.data_directory, 'workspace.sqlite'));
  try {
    const insert = db.prepare(`INSERT INTO audit_events
      (id, correlation_id, occurred_at, operation, project_id, environment, object_name, outcome, policy)
      VALUES (?, 'FIXTURE_PRIVATE_CORRELATION', ?, ?, ?, ?, 'FIXTURE_PRIVATE_OBJECT', ?, 'FIXTURE_PRIVATE_POLICY')`);
    db.exec('BEGIN IMMEDIATE');
    insert.run('selected-archive-event', timestamp, 'postgres.transfer.sqlite', project.id, 'PROD', 'succeeded');
    insert.run('outside-project-event', timestamp, 'postgres.transfer.sqlite', other.id, 'PROD', 'succeeded');
    insert.run('cancelled-workspace-event', timestamp, 'sftp.copy.cancel', null, 'DEV', 'failed');
    insert.run('timed-out-project-event', timestamp, 'sqlite.sql.file.timeout', project.id, 'DEV', 'failed');
    insert.run('uncertain-edit-event', timestamp, 'mysql.grid.update.unconfirmed', project.id, 'PROD', 'started');
    for (let i = 0; i < 110; i++) {
      insert.run(`newer-event-${i}`, '2025-02-02T03:00:00.000Z', 'project.rename', project.id, null, 'succeeded');
    }
    db.exec('COMMIT');
  } finally {
    db.close();
  }

  const firstPage = await command('list_audit_events', { before: null });
  assert.ok(firstPage.next_cursor);
  assert.ok(!firstPage.events.some(event => event.id === 'selected-archive-event'));
  const projected = await command('search_audit_events', { projectId: project.id, terms: [
    { text: '전송', operations: ['postgres.transfer.sqlite'], outcomes: [] },
    { text: 'prod', operations: [], outcomes: [] },
  ] });
  assert.deepEqual(projected.map(event => event.id), ['selected-archive-event']);
  assert.deepEqual(Object.keys(projected[0]).sort(), ['environment', 'id', 'occurred_at', 'operation', 'outcome', 'sequence', 'workspace_wide']);

  await page.reload();
  await page.getByLabel('프로젝트', { exact: true }).selectOption(project.id);
  const palette = page.getByRole('dialog', { name: '명령 팔레트', exact: true });
  const search = palette.getByRole('combobox', { name: '명령 검색', exact: true });
  const openPalette = async value => {
    await page.keyboard.press('Control+Shift+P');
    await search.fill(value);
  };
  const noMatches = () => palette.getByText(/일치하는 명령이 없습니다/).waitFor();
  await openPalette('FIXTURE_PRIVATE_OBJECT');
  await noMatches();
  for (const value of ['FIXTURE_PRIVATE_POLICY', 'FIXTURE_PRIVATE_CORRELATION', 'selected-archive-event']) {
    await search.fill(value);
    await noMatches();
  }
  await search.fill('SFTP 복사 2025-02-01 중단');
  await palette.getByRole('option', { name: /SFTP 복사.*중단.*작업 공간/ }).waitFor();
  await search.fill('SQLite SQL 파일 시간 초과 DEV');
  await palette.getByRole('option', { name: /SQLite SQL 파일 실행.*시간 초과/ }).waitFor();
  await search.fill('SQLite SQL 파일 실패 DEV');
  await noMatches();
  await search.fill('MySQL 행 변경 커밋 미확정 PROD');
  await palette.getByRole('option', { name: /MySQL 계열 행 변경.*커밋 미확정.*PROD/ }).waitFor();
  await search.fill('MySQL 행 변경 시작 PROD');
  await noMatches();
  await search.fill('감사 기록 SQLite 전송 완료 PROD 2025-02-01');
  await palette.getByRole('option', { name: /SQLite.*PostgreSQL 데이터 전송.*완료.*PROD/ }).waitFor();
  assert.equal(await palette.getByRole('option').count(), 1);
  await search.press('Enter');

  const audit = page.getByRole('region', { name: '작업 기록', exact: true });
  const selected = audit.locator('li.audit-selected');
  await selected.getByText('selected-archive-event', { exact: true }).waitFor();
  await selected.locator('details[open] summary:focus').waitFor();
  await audit.getByRole('button', { name: '이전', exact: true }).click();
  await audit.getByText('프로젝트 이름 변경', { exact: true }).first().waitFor();
  await selected.waitFor({ state: 'detached' });

  await page.getByLabel('프로젝트', { exact: true }).selectOption(other.id);
  await openPalette('SQLite 전송 완료 PROD 2025-02-01');
  await palette.getByRole('option', { name: /SQLite.*PostgreSQL 데이터 전송.*완료.*PROD/ }).waitFor();
  await search.press('Enter');
  await selected.getByText('outside-project-event', { exact: true }).waitFor();
}

async function main() {
  const browser = await chromium.connectOverCDP(process.env.STACKPORT_CDP_URL);
  try {
    await verify(browser.contexts()[0].pages()[0]);
    console.log('Windows audit search passed: protected fields, project scope, workspace events, display outcomes, old record focus, and return to latest.');
  } finally {
    await browser.close();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
