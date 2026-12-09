/* Run against a disposable Windows StackPort instance with WebView2 CDP enabled. */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { chromium } = require(process.env.STACKPORT_PLAYWRIGHT_PATH || 'playwright');

const root = process.env.STACKPORT_TEST_ROOT;
const data = process.env.STACKPORT_DATA_DIR;
assert.ok(root && data && path.resolve(data).startsWith(path.resolve(root) + path.sep));
const named = name => ({ name, exact: true });

async function verify(page) {
  const errors = [];
  page.on('pageerror', error => errors.push(String(error)));
  const invoke = (command, args) => page.evaluate(({ command, args }) => window.__TAURI_INTERNALS__.invoke(command, args), { command, args });
  const { id: projectId } = await invoke('create_project', { name: '일괄 선택 프로젝트' });
  const other = await invoke('create_project', { name: '별도 프로젝트' });
  const file = path.join(root, 'batch-selection.sqlite');
  const db = new DatabaseSync(file);
  db.exec('CREATE TABLE sample (value INTEGER)');
  db.close();
  const sqlite = await invoke('create_sqlite_profile', { projectId, name: '배치 파일', path: file, environment: 'DEV' });
  const postgresProfile = name => invoke('create_postgres_profile', { projectId, input: {
    name, host: 'localhost', port: 5432, database: 'fixture', username: 'fixture', environment: 'DEV', ca_path: null,
  } });
  const postgres = await postgresProfile('배치 분석');
  const omitted = await postgresProfile('별도 분석');
  for (const name of ['작업 서버', '별도 서버']) {
    await invoke('create_ssh_profile', { projectId, input: {
      name, host: 'localhost', port: 22, username: 'fixture', environment: 'DEV',
    } });
  }
  const origin = await invoke('create_database_folder', { projectId, parentId: null, name: '원본 폴더' });
  const destination = await invoke('create_database_folder', { projectId, parentId: null, name: '검증' });
  await invoke('move_database_connection', { projectId, engine: 'sqlite', profileId: sqlite.id, previousFolderId: null, folderId: origin.id });

  await page.reload();
  const projects = page.getByLabel('프로젝트', { exact: true });
  await projects.selectOption(projectId);
  const explorer = page.getByRole('complementary', named('작업 공간 탐색기'));
  const button = name => explorer.getByRole('button', named(name));
  const filter = explorer.getByRole('searchbox', named('탐색기 검색'));
  const actions = explorer.getByRole('group', named('선택한 연결 작업'));
  await button('여러 연결 선택').press('Enter');
  await filter.fill('배치 파일');
  await explorer.getByRole('checkbox', named('SQLite 배치 파일 선택')).press('Space');
  await actions.getByText('연결 1개 선택', { exact: true }).waitFor();
  await filter.fill('배치 분석');
  await button('검색 결과 선택').click();
  await filter.fill('작업 서버');
  await button('검색 결과 선택').click();
  await actions.getByText('연결 3개 선택', { exact: true }).waitFor();

  await button('DB 폴더 이동').click();
  const move = page.getByRole('dialog', named('선택한 연결을 폴더로 이동'));
  const preview = move.getByRole('list', named('이동할 연결과 현재 폴더'));
  assert.equal(await preview.getByRole('listitem').count(), 2);
  await preview.getByRole('listitem').filter({ hasText: '배치 파일' }).getByText('원본 폴더', { exact: true }).waitFor();
  await preview.getByRole('listitem').filter({ hasText: '배치 분석' }).getByText('데이터베이스 최상위', { exact: true }).waitFor();
  assert.equal(await move.getByRole('button', named('연결 이동')).isDisabled(), true);
  await move.getByLabel('이동할 폴더').selectOption(destination.id);
  await move.getByRole('button', named('연결 이동')).click();
  await move.waitFor({ state: 'detached' });
  await filter.fill('');
  const moved = explorer.getByRole('group', named('검증 폴더 내용'));
  await moved.getByRole('checkbox', { ...named('SQLite 배치 파일 선택'), checked: true }).waitFor();
  await moved.getByRole('checkbox', { ...named('PostgreSQL 배치 분석 선택'), checked: true }).waitFor();
  assert.equal(await explorer.getByRole('checkbox', named('PostgreSQL 별도 분석 선택')).isChecked(), false);
  const { placements } = await invoke('list_database_folders', { projectId });
  assert.deepEqual(placements.filter(item => item.folder_id === destination.id).map(item => item.profile_id).sort(), [sqlite.id, postgres.id].sort());
  assert.ok(placements.every(item => item.profile_id !== omitted.id));

  async function exportSelection(label, title, fileName, count) {
    const jsonPath = path.join(root, fileName);
    await button(label).click();
    const dialog = page.getByRole('dialog', named(title));
    await dialog.getByRole('checkbox', { checked: true }).first().waitFor();
    assert.equal(await dialog.getByRole('checkbox', { checked: true }).count(), count);
    assert.equal(await dialog.getByRole('checkbox').count(), count);
    await dialog.getByRole('textbox', { name: /^새 JSON 파일 경로/ }).fill(jsonPath);
    await dialog.getByRole('button', named('선택한 연결 내보내기')).click();
    await dialog.getByRole('status').getByText(`${title.replace(' 내보내기', '')} ${count}개를 내보냈습니다.`).waitFor();
    await dialog.getByRole('button', named('완료')).click();
    return JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
  }
  const exportedDb = await exportSelection('DB 내보내기', '데이터베이스 연결 내보내기', 'batch-db.json', 2);
  assert.equal(exportedDb.format, 'stackport.database-profiles');
  assert.equal(exportedDb.version, 1);
  assert.deepEqual(exportedDb.profiles.map(item => item.connection.settings.name).sort(), [sqlite.name, postgres.settings.name].sort());
  assert.equal(exportedDb.profiles.find(item => item.connection.engine === 'sqlite').connection.settings.path, undefined);
  const exportedSsh = await exportSelection('SSH 내보내기', 'SSH 연결 내보내기', 'batch-ssh.json', 1);
  assert.equal(exportedSsh.format, 'stackport.ssh-profiles');
  assert.equal(exportedSsh.version, 1);
  assert.deepEqual(exportedSsh.profiles.map(item => item.name), ['작업 서버']);

  await button('선택 해제').click();
  await actions.getByText('연결 0개 선택', { exact: true }).waitFor();
  await button('모두 선택').click();
  await actions.getByText('연결 5개 선택', { exact: true }).waitFor();
  await projects.selectOption(other.id);
  await actions.waitFor({ state: 'detached' });
  await projects.selectOption(projectId);
  assert.equal(await explorer.getByRole('checkbox').count(), 0);
  assert.deepEqual(errors, []);
}

async function main() {
  const browser = await chromium.connectOverCDP(process.env.STACKPORT_CDP_URL);
  try {
    const page = browser.contexts()[0].pages()[0];
    await page.waitForFunction(() => typeof window.__TAURI_INTERNALS__?.invoke === 'function');
    await verify(page);
    console.log('Windows explorer batch selection, folder preview and move, selected DB and SSH export, and project reset passed.');
  } finally {
    await browser.close();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
