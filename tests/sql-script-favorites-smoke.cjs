/* Windows, using an isolated StackPort instance and the real Tauri commands. */
const { chromium } = require(process.env.STACKPORT_PLAYWRIGHT_PATH || 'playwright');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

async function main() {
  const root = process.env.STACKPORT_TEST_ROOT;
  const data = process.env.STACKPORT_DATA_DIR;
  const database = process.env.STACKPORT_TEST_DATABASE;
  assert.ok(root && data && database && [data, database].every(value => path.resolve(value).startsWith(path.resolve(root) + path.sep)));
  const folder = path.join(root, 'private-parent-sql-clip');
  const filename = '월말 보고서.sql';
  const script = path.join(folder, filename);
  fs.mkdirSync(folder);
  fs.writeFileSync(script, Buffer.from("SELECT 'café';\r\n", 'latin1'));
  const browser = await chromium.connectOverCDP(process.env.STACKPORT_CDP_URL);
  const page = browser.contexts()[0].pages()[0];
  const errors = [];
  page.on('pageerror', error => errors.push(String(error)));
  const command = (command, args) => page.evaluate(({ command, args }) => window.__TAURI_INTERNALS__.invoke(command, args), { command, args });
  try {
    await page.waitForFunction(() => typeof window.__TAURI_INTERNALS__?.invoke === 'function');
    const project = await command('create_project', { name: '보고서 작업 공간' });
    const sqlite = await command('create_sqlite_profile', { projectId: project.id, name: 'SQLite 개발', path: database, environment: 'DEV' });
    const mysql = await command('create_mysql_profile', { projectId: project.id, input: {
      name: 'MySQL 운영', host: 'localhost', port: 3306, database: 'reports', username: 'reader', environment: 'PROD', tls: true,
    } });
    await page.reload();
    await page.getByRole('combobox', { name: '프로젝트', exact: true }).selectOption(project.id);
    const explorer = page.getByRole('complementary', { name: '작업 공간 탐색기' });
    const scope = (name) => explorer.getByRole('group', { name: '즐겨찾기 범위' }).getByRole('button', { name, exact: true });
    const favorite = name => explorer.getByRole('button', { name: `프로젝트 즐겨찾기 ${name} 열기`, exact: true });
    const editor = page.getByRole('textbox', { name: 'SQL 쿼리', exact: true });
    const tabs = page.getByRole('tablist', { name: 'SQL 문서', exact: true });
    const open = async () => {
      await page.getByRole('button', { name: 'SQL 파일 열기', exact: true }).click();
      const dialog = page.getByRole('dialog', { name: 'SQL 파일 열기', exact: true });
      await dialog.getByLabel('SQL 파일 경로').fill(script);
      await dialog.getByLabel('파일 인코딩').selectOption('windows-1252');
      await dialog.getByRole('button', { name: '새 탭에서 열기', exact: true }).click();
      await dialog.waitFor({ state: 'hidden' });
      await editor.waitFor();
    };
    const pin = async name => {
      const label = `${filename} ${name} 즐겨찾기`;
      await page.getByRole('button', { name: label, exact: true }).click();
      await page.getByRole('button', { name: label, exact: true, pressed: true }).waitFor();
    };

    await explorer.getByRole('button', { name: 'SQLite 개발 DEV', exact: true }).click();
    await scope('개인').click();
    await open();
    await pin('개인');
    await scope('프로젝트').click();
    await pin('프로젝트');
    const stored = await command('list_workspace_favorites', { projectId: project.id });
    assert.equal(stored.length, 2);
    assert.equal(stored[0].target.script_id, stored[1].target.script_id);
    assert.equal(stored[0].sql_script.profile_id, sqlite.id);
    assert.doesNotMatch(JSON.stringify(stored), /private-parent-sql-clip|SELECT|windows-1252/);
    await editor.fill('-- 편집 중인 탭');
    fs.writeFileSync(script, Buffer.from("SELECT 'résumé';\r\n", 'latin1'));
    await favorite(filename).click();
    await page.waitForFunction(() => document.getElementById('sql-editor')?.value === "SELECT 'résumé';\n");
    assert.equal(await tabs.getByRole('tab', { name: filename, exact: true }).count(), 2);
    await tabs.getByRole('tab', { name: filename, exact: true }).first().click();
    assert.equal(await editor.inputValue(), '-- 편집 중인 탭');
    await editor.fill("SELECT 'café';\n");

    await page.keyboard.press('Control+Shift+P');
    const palette = page.getByRole('dialog', { name: '명령 팔레트' });
    const search = palette.getByRole('combobox', { name: '명령 검색' });
    await search.fill('private-parent-sql-clip');
    await palette.getByText(/일치하는 명령이 없습니다/).waitFor();
    await search.fill(filename);
    const result = palette.getByRole('option', { name: /월말 보고서\.sql.*개인.*프로젝트/ });
    await result.waitFor();
    assert.equal(await result.count(), 1);
    await search.press('Enter');
    await page.waitForFunction(() => document.getElementById('sql-editor')?.value === "SELECT 'résumé';\n");

    await explorer.getByRole('button', { name: 'MySQL MySQL 운영 열기', exact: true }).click();
    await page.getByRole('button', { name: 'SQL 편집기', exact: true }).click();
    await open();
    await pin('프로젝트');
    const items = (await command('list_workspace_favorites', { projectId: project.id })).filter(item => item.scope === 'project');
    assert.equal(items.length, 2);
    assert.ok(items.some(item => item.sql_script.profile_id === mysql.id));
    await explorer.getByRole('button', { name: 'SQLite 개발 DEV', exact: true }).click();
    const mysqlFavorite = favorite(filename).filter({ has: page.getByText('SQL 파일 · MySQL 운영', { exact: true }) });
    await mysqlFavorite.click();
    const offline = page.getByRole('region', { name: '오프라인 SQL 편집기' });
    const offlineEditor = offline.getByRole('textbox', { name: 'SQL 쿼리' });
    await offlineEditor.waitFor();
    assert.equal(await offlineEditor.inputValue(), "SELECT 'résumé';\n");
    await page.waitForFunction(() => document.activeElement === document.querySelector('.offline-sql-workspace [role="tabpanel"]:not([hidden]) textarea'));
    assert.equal(await offline.getByRole('button', { name: 'SQL 실행', exact: true }).count(), 0);
    assert.equal(await page.getByRole('dialog', { name: 'MySQL 연결', exact: true }).count(), 0);

    await offlineEditor.fill("SELECT 'édité';\n");
    await offline.getByRole('button', { name: 'SQL 파일로 저장', exact: true }).click();
    const destination = path.join(root, '오프라인 편집본.sql');
    const save = page.getByRole('dialog', { name: 'SQL 파일로 저장', exact: true });
    await save.getByLabel('새 SQL 파일 경로').fill(destination);
    await save.getByRole('button', { name: '새 파일에 저장', exact: true }).click();
    await save.waitFor({ state: 'hidden' });
    assert.deepEqual(fs.readFileSync(destination), Buffer.from("SELECT 'édité';\r\n", 'latin1'));
    assert.deepEqual(fs.readFileSync(script), Buffer.from("SELECT 'résumé';\r\n", 'latin1'));
    await mysqlFavorite.click();
    await offline.getByRole('tab', { name: filename, exact: true, selected: true }).waitFor();
    fs.unlinkSync(script);
    await mysqlFavorite.click();
    const error = page.getByRole('dialog', { name: 'SQL 파일 즐겨찾기', exact: true });
    await error.getByRole('alert').getByText(/SQL 파일을 열 수 없습니다/).waitFor();
    await error.getByRole('button', { name: '닫기', exact: true }).click();
    await page.getByRole('button', { name: `${filename} 프로젝트 즐겨찾기`, exact: true, pressed: true }).click();
    await mysqlFavorite.waitFor({ state: 'detached' });
    assert.deepEqual(errors, []);
    console.log('Windows SQL script favorites passed: scopes, latest encoded content, unsaved tabs, path privacy, offline MySQL editing and saving, and stale-file removal.');
  } finally {
    await browser.close();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
