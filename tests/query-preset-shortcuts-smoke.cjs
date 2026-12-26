/* Windows, using an isolated StackPort instance and the real Tauri commands. */
const { chromium } = require(process.env.STACKPORT_PLAYWRIGHT_PATH || 'playwright');
const assert = require('node:assert/strict');
const path = require('node:path');

const root = process.env.STACKPORT_TEST_ROOT;
const data = process.env.STACKPORT_DATA_DIR;
const file = process.env.STACKPORT_TEST_DATABASE;
if (!root || !data || !file || ![data, file].every(value => path.resolve(value).startsWith(path.resolve(root) + path.sep))) {
  throw new Error('Use an isolated worktree fixture and data directory.');
}

async function main() {
  const browser = await chromium.connectOverCDP(process.env.STACKPORT_CDP_URL);
  const page = browser.contexts()[0].pages()[0];
  const errors = [];
  page.on('pageerror', error => errors.push(String(error)));
  const command = (name, args) => page.evaluate(({ name, args }) => window.__TAURI_INTERNALS__.invoke(name, args), { name, args });
  try {
    await page.waitForFunction(() => typeof window.__TAURI_INTERNALS__?.invoke === 'function');
    const project = await command('create_project', { name: '조건 즐겨찾기 프로젝트' });
    const other = await command('create_project', { name: '다른 프로젝트' });
    const sqlite = await command('create_sqlite_profile', { projectId: project.id, name: '고객 목록', path: file, environment: 'DEV' });
    const postgres = await command('create_postgres_profile', { projectId: project.id, input: {
      name: '보고서 연결', host: 'localhost', port: 5432, database: 'reports', username: 'reader', environment: 'PROD',
    } });
    const sqliteTarget = { engine: 'sqlite', profile_id: sqlite.id, object: 'people' };
    const postgresTarget = { engine: 'postgres', profile_id: postgres.id, revision: postgres.revision, schema: 'public', object: 'reports' };
    const create = (target, name, value) => command('write_table_query_preset', { target, write: {
      kind: 'create', name, clauses: {
        conjunction: 'all', filters: [{ column: 'name', condition: { kind: 'eq', value: { kind: 'text', value } } }], sort: [],
      },
    } });
    await create(sqliteTarget, '고객 확인 조건', '사용자 205');
    await create(postgresTarget, '보고서 확인 조건', '보고서 검증 값');
    const [saved] = await command('list_table_query_presets', { target: sqliteTarget });
    assert.deepEqual(await command('list_query_preset_shortcuts', { projectId: other.id }), []);
    await page.reload();
    await page.getByRole('combobox', { name: '프로젝트', exact: true }).selectOption(project.id);
    const explorer = page.getByRole('complementary', { name: '작업 공간 탐색기' });
    const scopes = explorer.getByRole('group', { name: '즐겨찾기 범위' });
    await scopes.getByRole('button', { name: '프로젝트', exact: true }).click();
    const palette = page.getByRole('dialog', { name: '명령 팔레트', exact: true });
    const input = palette.getByRole('combobox', { name: '명령 검색' });
    const search = async term => {
      await page.keyboard.press('Control+Shift+P');
      await input.fill(term);
    };
    const preset = page.getByRole('dialog', { name: '저장된 조회 조건', exact: true });
    const selection = preset.getByRole('combobox', { name: '조회 조건', exact: true });
    await search('사용자 205');
    await palette.getByText(/일치하는 명령이 없습니다/).waitFor();
    assert.equal(await palette.getByRole('option').count(), 0);
    await input.fill('고객 확인 조건');
    await palette.getByRole('option', { name: /고객 확인 조건.*저장된 조회 조건/ }).waitFor();
    await input.press('Enter');
    await selection.waitFor();
    assert.equal(await selection.inputValue(), saved.id);
    const [windowBox, selectBox, nameBox] = await Promise.all([
      preset.boundingBox(), selection.boundingBox(), preset.getByLabel('새 조건 이름').boundingBox(),
    ]);
    assert.ok(selectBox.x - windowBox.x >= 16 && Math.abs(selectBox.x - nameBox.x) <= 1
      && Math.abs(selectBox.width - nameBox.width) <= 1, 'The saved condition and the new name should align.');
    if (process.env.STACKPORT_TEST_SCREENSHOT) await preset.screenshot({ path: process.env.STACKPORT_TEST_SCREENSHOT });
    const summary = page.locator('.table-query-sql summary');
    await summary.waitFor();
    assert.equal(await summary.textContent(), 'people · 조회 SQL');
    const pin = preset.getByRole('button', { name: '고객 확인 조건 프로젝트 즐겨찾기', exact: true });
    await pin.click();
    await preset.getByRole('button', { name: '고객 확인 조건 프로젝트 즐겨찾기', exact: true, pressed: true }).waitFor();
    await preset.getByRole('button', { name: '닫기', exact: true }).click();
    const favorite = explorer.getByRole('button', { name: '프로젝트 즐겨찾기 고객 확인 조건 열기', exact: true });
    await favorite.click();
    await selection.waitFor();
    assert.equal(await selection.inputValue(), saved.id);
    await preset.getByRole('button', { name: '적용', exact: true }).click();
    await preset.waitFor({ state: 'hidden' });
    await page.locator('.results-card tbody').getByText('사용자 205', { exact: true }).waitFor();
    assert.match(await summary.textContent(), /필터 1개/);

    await search('보고서 확인 조건');
    await palette.getByRole('option', { name: /보고서 확인 조건/ }).waitFor();
    await input.press('Enter');
    const login = page.getByRole('dialog', { name: 'PostgreSQL 연결', exact: true });
    await login.waitFor();
    await login.getByRole('button', { name: '취소', exact: true }).click();
    await login.waitFor({ state: 'hidden' });
    assert.equal(await preset.count(), 0);
    await favorite.click();
    await selection.waitFor();
    await preset.getByRole('button', { name: '삭제', exact: true }).click();
    await preset.getByRole('button', { name: '조건 삭제', exact: true }).click();
    await preset.getByText('저장된 조건이 없습니다.').waitFor();
    await preset.getByRole('button', { name: '닫기', exact: true }).click();
    await favorite.waitFor({ state: 'detached' });
    assert.deepEqual(errors, []);
    console.log('Windows saved-query shortcuts passed: metadata-only search, SQLite review/apply, project pin/delete, and PostgreSQL authentication cancellation.');
  } finally {
    await browser.close();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
