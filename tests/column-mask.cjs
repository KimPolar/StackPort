// Run twice against the same isolated workspace. Start the app with
// STACKPORT_MASK_COLUMNS=["account_key"] and use STACKPORT_MASK_PHASE=save
// on the first run, then restore after a full app restart.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { chromium } = require(process.env.STACKPORT_PLAYWRIGHT_PATH || 'playwright');
const root = process.env.STACKPORT_TEST_ROOT;
const role = (scope, kind, name) => scope.getByRole(kind, { name, exact: true });
const button = (scope, name) => role(scope, 'button', name);
const phase = process.env.STACKPORT_MASK_PHASE;
const marker = '••••';

async function verifySettings(page, invoke) {
  const settings = () => invoke('column_mask_settings');
  assert.deepEqual((await settings()).locked, ['account_key']);
  await page.keyboard.press('Control+Shift+P');
  const palette = role(page, 'dialog', '명령 팔레트');
  await role(palette, 'combobox', '명령 검색').fill('열 마스킹');
  await palette.getByRole('option', { name: /열 마스킹/ }).first().click();
  const dialog = role(page, 'dialog', '화면 설정');
  const panel = role(dialog, 'tabpanel', '열 마스킹');
  await panel.getByText(/실행 환경에서 고정/).waitFor();
  const field = panel.getByRole('textbox', { name: /가릴 열 이름/ });
  const save = button(dialog, '마스킹 저장');
  const capture = async name => {
    assert.ok(await dialog.evaluate(el => [el, ...el.querySelectorAll('.appearance-tabs,.mask-panel,.mask-footer')]
      .every(node => node.scrollWidth <= node.clientWidth + 1 && node.getBoundingClientRect().right <= innerWidth + 1)));
    await dialog.screenshot({ path: path.join(root, name + '.png') });
  };
  if (phase === 'save') {
    assert.deepEqual((await settings()).active, []);
    await button(panel, 'email').click();
    assert.equal(await field.inputValue(), 'email');
    await field.fill('email\nEMAIL\n  전화번호  \nphoto');
    await page.keyboard.press('Escape');
    await button(dialog, '계속 편집').click();
    await save.click();
    await dialog.getByText(/저장됨 · 앱을 다시 시작하면/).waitFor();
    const stored = await settings();
    assert.deepEqual(stored.columns, ['email', '전화번호', 'photo']);
    assert.deepEqual(stored.active, []);
    await assert.rejects(invoke('save_column_mask_settings', { revision: stored.revision - 1, columns: [] }), /다른 창/);
    await capture('mask-pending');
  } else {
    assert.equal(await field.inputValue(), 'email\n전화번호\nphoto');
    assert.deepEqual((await settings()).active, ['email', '전화번호', 'photo']);
    await capture('mask-settings');
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.waitForFunction(() => document.documentElement.dataset.colorScheme === 'dark');
    await page.setViewportSize({ width: 385, height: 670 });
    await capture('mask-narrow');
    await page.setViewportSize({ width: 1450, height: 930 });
    await page.emulateMedia({ colorScheme: 'light' });
    await field.fill('other');
    await button(dialog, '닫기').click();
    await button(dialog, '버리고 닫기').click();
    await dialog.waitFor({ state: 'detached' });
    assert.deepEqual((await settings()).columns, ['email', '전화번호', 'photo']);
  }
}

async function verifyGrid(page, invoke) {
  const file = path.join(root, 'masked.sqlite');
  assert.ok(!fs.existsSync(file));
  const db = new DatabaseSync(file);
  db.exec("CREATE TABLE users(account_key INTEGER PRIMARY KEY, name TEXT, EMAIL TEXT, 전화번호 TEXT, photo BLOB);" +
    "INSERT INTO users VALUES(1234567,'sample','private@example.com','010-5555-5555',X'DEADBEEF'),(1234568,'other',NULL,NULL,NULL);");
  db.close();
  const project = await invoke('create_project', { name: '마스킹 검증' });
  await invoke('create_sqlite_profile', { projectId: project.id, name: '연락처', path: file, environment: 'DEV' });
  await page.reload();
  await page.getByLabel('프로젝트', { exact: true }).selectOption(project.id);
  const explorer = role(page, 'complementary', '작업 공간 탐색기');
  await button(explorer, '연락처 DEV').click();
  await button(explorer, 'users').click();
  const grid = page.locator('table').filter({ has: page.getByText('sample', { exact: true }) });
  await grid.waitFor();
  const check = text => {
    assert.doesNotMatch(text, /123456[78]|private@example|5555|DEADBEEF/i);
    assert.equal(text.split(marker).length - 1, 8);
    assert.match(text, /sample/);
  };
  check(await grid.innerText());
  assert.doesNotMatch(await grid.evaluate(el => el.outerHTML), /123456[78]|private@example|5555|DEADBEEF/i);
  assert.equal(await grid.getByRole('button', { name: /편집|삭제/ }).count(), 0);
  await grid.screenshot({ path: path.join(root, 'mask-grid.png') });
  await page.evaluate(() => Object.defineProperty(navigator.clipboard, 'writeText', {
    configurable: true, value: async text => { window.testRows = text; },
  }));
  await button(page, '행 선택').click();
  await grid.getByLabel('이 페이지의 행 모두 선택').check();
  const options = role(page, 'group', '선택한 행 복사 옵션');
  for (const format of ['tsv', 'csv', 'json', 'sql']) {
    await options.getByLabel('복사 형식').selectOption(format);
    await page.evaluate(() => { window.testRows = null; });
    await button(options, '선택한 행 복사').click();
    await page.waitForFunction(() => typeof window.testRows === 'string');
    check(await page.evaluate(() => window.testRows));
  }
  await button(page, '행 선택').click();
  for (const format of ['CSV', 'JSON']) {
    const output = path.join(root, 'masked.' + format.toLowerCase());
    await button(page, '결과 내보내기').click();
    const dialog = role(page, 'dialog', '결과 내보내기');
    await dialog.getByLabel('파일 형식').selectOption(format);
    await dialog.getByLabel('새 ' + format + ' 파일 경로').fill(output);
    await button(dialog, format + ' 저장').click();
    await dialog.waitFor({ state: 'detached' });
    await page.getByText('마스킹 8개', { exact: true }).waitFor();
    check(fs.readFileSync(output, 'utf8'));
  }
}

async function run() {
  assert.ok(['save', 'restore'].includes(phase));
  assert.match(process.env.STACKPORT_CDP_URL, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.ok(root && path.isAbsolute(root) && root !== path.parse(root).root);
  const browser = await chromium.connectOverCDP(process.env.STACKPORT_CDP_URL);
  const [page] = browser.contexts()[0].pages();
  try {
    page.setDefaultTimeout(12_000);
    await page.setViewportSize({ width: 1450, height: 930 });
    await page.emulateMedia({ colorScheme: 'light' });
    await button(page, '명령 팔레트').waitFor();
    const invoke = (name, args) => page.evaluate(({ name, args }) => window.__TAURI_INTERNALS__.invoke(name, args), { name, args });
    const info = await invoke('get_runtime_info');
    const rel = path.relative(fs.realpathSync.native(root), fs.realpathSync.native(info.data_directory));
    assert.ok(rel && !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep));
    await verifySettings(page, invoke);
    if (phase === 'restore') await verifyGrid(page, invoke);
    console.log('SQLite mask ' + phase + ' passed.');
  } catch (error) {
    await page.screenshot({ path: path.join(root, 'mask-' + phase + '-failure.png') }).catch(() => {});
    throw error;
  } finally { await browser.close(); }
}
run().catch(error => { console.error(error); process.exitCode = 1; });
