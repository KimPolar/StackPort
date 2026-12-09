/* Each restart uses the same isolated metadata directory and a fresh WebView2 profile. */
const { chromium } = require(process.env.STACKPORT_PLAYWRIGHT_PATH || 'playwright');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { requestClose, withSecondDesktopInstance } = require('./desktop-instance.cjs');

const root = process.env.STACKPORT_TEST_ROOT;
const data = process.env.STACKPORT_DATA_DIR;
const firstText = "SELECT 'synthetic protected crash checkpoint A'";
const latestText = "SELECT 'synthetic protected graceful checkpoint B'";
const profileName = '초안 복구 SQLite';

async function waitFor(check, description) {
  for (let attempt = 0; attempt < 60; attempt++) {
    if (await check()) return;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error(description);
}

function editor(page) {
  return page.getByRole('textbox', { name: 'SQL 쿼리', exact: true });
}

async function recover(page, text) {
  await page.getByRole('button', { name: 'SQL 초안 복구 열기', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'SQL 초안 복구', exact: true });
  await dialog.getByRole('button', { name: 'SQL 1 복구', exact: true }).click();
  await dialog.waitFor({ state: 'detached' });
  await page.getByRole('tab', { name: '복구 · SQL 1', exact: true, selected: true }).waitFor();
  await editor(page).waitFor();
  assert.equal(await editor(page).inputValue(), text);
}

async function closeApp(page, pid, action) {
  requestClose(pid);
  const dialog = page.getByRole('dialog', { name: '앱 종료', exact: true });
  await dialog.getByText('저장하지 않은 SQL 초안 1개', { exact: true }).waitFor();
  await Promise.all([page.waitForEvent('close'), dialog.getByRole('button', { name: action, exact: true }).click()]);
}

async function main() {
  assert.ok(root && data && path.resolve(data).startsWith(path.resolve(root) + path.sep), 'Use isolated app data.');
  const browser = await chromium.connectOverCDP(process.env.STACKPORT_CDP_URL);
  const primary = browser.contexts()[0].pages()[0];
  const command = (name, args) => primary.evaluate(({ name, args }) => window.__TAURI_INTERNALS__.invoke(name, args), { name, args });
  const sidecar = path.join(data, 'workspace.sql-recovery.sqlite');
  try {
    const other = await command('create_project', { name: 'A 다른 프로젝트' });
    const project = await command('create_project', { name: 'Z 초안 프로젝트' });
    const profile = await command('create_sqlite_profile', {
      projectId: project.id, name: profileName, path: process.env.STACKPORT_TEST_DATABASE, environment: 'DEV',
    });
    await withSecondDesktopInstance(root, async (invoke, page) => {
      const selector = page.getByLabel('프로젝트', { exact: true });
      await selector.selectOption(project.id);
      await page.getByRole('button', { name: `${profileName} DEV`, exact: true }).click();
      await editor(page).fill('SELECT 17');
      assert.equal((await invoke('get_sql_recovery')).enabled, false);
      assert.equal(fs.existsSync(sidecar), false);
      await page.keyboard.press('Control+Shift+P');
      const palette = page.getByRole('dialog', { name: '명령 팔레트', exact: true });
      const search = palette.getByRole('combobox', { name: '명령 검색', exact: true });
      await search.fill('SQL 초안 복구');
      await palette.getByRole('option', { name: /SQL 초안 복구/ }).waitFor();
      await search.press('Enter');
      const dialog = page.getByRole('dialog', { name: 'SQL 초안 복구', exact: true });
      await dialog.getByLabel('미저장 SQL 초안 자동 복구', { exact: true }).check();
      await dialog.getByRole('button', { name: '닫기', exact: true }).click();
      await editor(page).fill(firstText);
      await waitFor(async () => (await invoke('get_sql_recovery')).drafts[0]?.document.text === firstText, 'Draft checkpoint was not saved.');
      assert.equal(fs.readFileSync(sidecar).includes(Buffer.from(firstText)), false);
      assert.equal(JSON.stringify(await invoke('get_workspace_resume')).includes(firstText), false);
      await selector.selectOption(other.id);
      await waitFor(async () => (await invoke('get_workspace_resume')).state?.project_id === other.id, 'The other project was not saved.');
    });
    // The helper terminates the isolated process without the StackPort close flow.
    await withSecondDesktopInstance(root, async (invoke, page, pid) => {
      const selector = page.getByLabel('프로젝트', { exact: true });
      await selector.locator('option:checked').filter({ hasText: other.name }).waitFor({ state: 'attached' });
      await recover(page, firstText);
      assert.equal(await selector.inputValue(), project.id);
      assert.equal((await invoke('get_sql_recovery')).drafts[0].profile_id, profile.id);
      await editor(page).fill(latestText);
      await closeApp(page, pid, '초안 보관 후 종료');
    });

    await withSecondDesktopInstance(root, async (invoke, page, pid) => {
      assert.equal((await invoke('get_sql_recovery')).drafts[0].document.text, latestText);
      await recover(page, latestText);
      await closeApp(page, pid, '남은 초안 버리고 종료');
    });
    const empty = await command('get_sql_recovery');
    assert.deepEqual(empty.drafts, []);
    const orphan = {
      id: 'fixture-missing-profile', project_id: project.id, profile_id: 'missing-profile', project_name: project.name,
      profile_name: '삭제된 연결', title: '연결 없는 초안', document: { text: firstText, line_ending: 'lf', bom: false, encoding: 'utf-8' },
    };
    assert.equal((await command('save_sql_recovery', { expectedRevision: empty.revision, enabled: true, drafts: [orphan] })).status, 'saved');
    await withSecondDesktopInstance(root, async (invoke, page) => {
      await page.getByRole('button', { name: 'SQL 초안 복구 열기', exact: true }).click();
      const dialog = page.getByRole('dialog', { name: 'SQL 초안 복구', exact: true });
      await dialog.getByRole('button', { name: '연결 없는 초안 복구', exact: true }).click();
      await dialog.getByRole('alert').getByText(/원래 데이터베이스 연결을 찾을 수 없습니다/).waitFor();
      await dialog.getByRole('button', { name: '연결 없는 초안 파일로 저장', exact: true }).click();
      const file = page.getByRole('dialog', { name: 'SQL 파일로 저장', exact: true });
      const destination = path.join(root, '연결 없는 초안.sql');
      await file.getByLabel('새 SQL 파일 경로', { exact: true }).fill(destination);
      await file.getByRole('button', { name: '새 파일에 저장', exact: true }).click();
      await file.waitFor({ state: 'detached' });
      assert.equal(fs.readFileSync(destination, 'utf8'), firstText);
      await waitFor(async () => (await invoke('get_sql_recovery')).drafts.length === 0, 'The exported checkpoint was not cleared.');
    });
    console.log('Windows SQL draft protection, opt-in autosave, abrupt restart, keep and discard, and missing connection export passed.');
  } finally {
    await browser.close();
  }
}

main().catch(error => { console.error(error); process.exit(1); });
