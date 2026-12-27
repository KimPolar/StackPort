/* Run with a disposable Windows WebView2 instance and a new, empty workspace. */
const { chromium } = require(process.env.STACKPORT_PLAYWRIGHT_PATH || 'playwright');
const { DatabaseSync } = require('node:sqlite');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = process.env.STACKPORT_TEST_ROOT;
const named = name => ({ name, exact: true });
const button = (scope, name) => scope.getByRole('button', named(name));

async function main() {
  assert(root && path.isAbsolute(root));
  const browser = await chromium.connectOverCDP(process.env.STACKPORT_CDP_URL);
  try {
    const page = browser.contexts()[0].pages()[0];
    page.setDefaultTimeout(10000);
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    await page.waitForFunction(() => typeof window.__TAURI_INTERNALS__?.invoke === 'function');
    const invoke = (name, args) => page.evaluate(({ name, args }) => window.__TAURI_INTERNALS__.invoke(name, args), { name, args });
    const runtime = await invoke('get_runtime_info');
    assert(fs.realpathSync.native(runtime.data_directory).startsWith(fs.realpathSync.native(root) + path.sep));
    assert.deepEqual(await invoke('list_projects'), []);
    const dialog = page.getByRole('dialog', named('작업 현황'));
    const status = page.locator('#workspace-status');
    const open = button(status, '작업 현황');
    const backups = dialog.getByRole('region', named('예약 백업'));
    const db = dialog.locator('.operations-db-row');
    await open.click();
    await backups.getByText('등록된 백업 일정이 없습니다.').waitFor();
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'detached' });
    assert(await open.evaluate(node => node === document.activeElement));

    const project = await invoke('create_project', { name: '물류 서비스' });
    const file = path.join(root, 'private-monitor-source.sqlite');
    const source = new DatabaseSync(file);
    source.exec('CREATE TABLE inventory(id INTEGER PRIMARY KEY)');
    source.close();
    const profile = await invoke('create_sqlite_profile', { projectId: project.id, name: '재고 관리', path: file, environment: 'PROD' });
    const directory = fs.mkdtempSync(path.join(root, 'private-output-'));
    const plan = { directory, prefix: 'snapshot', retention_days: 7, timeout_seconds: 60, retry_limit: 0 };
    const saved = await invoke('save_sqlite_backup_plan', { profileId: profile.id, input: plan });
    const result = await invoke('run_sqlite_backup_plan', { profileId: profile.id, revision: saved.plan.revision });
    assert.equal(result.status, 'succeeded');

    await page.reload();
    await page.getByLabel('프로젝트', { exact: true }).selectOption(project.id);
    await button(page, '재고 관리 PROD').click();
    await button(status, '터미널 탭 0개').click();
    await button(page, 'CMD 열기').click();
    await button(page, 'CMD 1 터미널 닫기').waitFor();
    await page.keyboard.press('Control+Shift+P');
    const palette = page.getByRole('dialog', named('명령 팔레트'));
    await palette.getByRole('combobox', named('명령 검색')).fill('작업 현황');
    await palette.getByRole('option', { name: /작업 현황/ }).first().click();
    await dialog.locator('.operations-sessions summary').click();
    await dialog.locator('.operations-sessions').getByText('CMD 1', { exact: true }).waitFor();
    await backups.getByText('비활성 1').waitFor();
    await backups.getByText('완료').waitFor();
    assert.equal(await db.count(), 1);
    await db.getByText('로컬 파일').waitFor();
    await invoke('save_sqlite_backup_plan', { profileId: profile.id, input: {
      ...plan, revision: saved.plan.revision, next_at: Math.floor(Date.now() / 1000) + 86400,
    } });
    await backups.getByText('예약 1', { exact: true }).waitFor();
    await backups.getByText(/다음 실행 \d/).waitFor();
    assert.doesNotMatch(await dialog.innerHTML(), /private-output-|private-monitor-source/);
    await button(db, '재고 관리').click();
    const editor = button(page, 'SQL 편집기');
    if (await editor.getAttribute('aria-expanded') === 'false') await editor.click();
    await page.getByLabel('SQL 쿼리').fill('WITH RECURSIVE private_numbers(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM private_numbers WHERE n<1000000000) SELECT sum(n) FROM private_numbers');
    await page.getByRole('button', { name: '쿼리 실행' }).click();
    await status.getByText('SQLite 쿼리 실행 중').waitFor();
    await open.click();
    await db.getByText('쿼리 실행 중').waitFor();
    await backups.getByText('완료').waitFor();
    assert.doesNotMatch(await dialog.innerHTML(), /private_numbers|private-output-|private-monitor-source/);
    await dialog.screenshot({ path: path.join(root, 'operations-overview.png') });
    await page.setViewportSize({ width: 380, height: 550 });
    await page.evaluate(() => { document.documentElement.dataset.colorScheme = 'dark'; });
    assert(await dialog.locator('.operations-body').evaluate(node =>
      node.scrollWidth <= node.clientWidth && node.scrollHeight > node.clientHeight));
    await button(backups, '백업 현황 새로고침').click();
    await dialog.screenshot({ path: path.join(root, 'operations-narrow.png') });
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'detached' });
    await page.setViewportSize({ width: 1320, height: 860 });
    await button(page, '쿼리 중단').click();
    await status.getByText(/SQLite 쿼리/).waitFor({ state: 'hidden' });
    await open.click();
    await db.getByText('로컬 파일').waitFor();
    await button(backups, '백업 실행 기록').click();
    const history = page.getByRole('region', named('백업 실행 기록'));
    await history.getByText(/재고 관리/).first().waitFor();
    await open.click();
    await button(backups, '백업 실행 기록').click();
    await history.getByText(/재고 관리/).first().waitFor();
    await open.click();
    await dialog.locator('.operations-sessions summary').click();
    await dialog.locator('.operations-sessions').getByText('CMD 1', { exact: true }).click();
    await button(page, 'CMD 1 터미널 닫기').click();
    assert.deepEqual(errors, []);
    console.log('Operations passed on Windows: palette, session and DB navigation, SQLite cancel, schedule updates and narrow dialog.');
  } finally {
    await browser.close();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
