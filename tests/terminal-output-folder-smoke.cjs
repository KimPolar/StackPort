// Run with a fresh WebView2 profile, workspace and copy of stackport.exe under STACKPORT_TEST_ROOT.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require(process.env.STACKPORT_PLAYWRIGHT_PATH || 'playwright');
const { pickFolder } = require('./terminal-tool-picker.cjs');

const root = process.env.STACKPORT_TEST_ROOT;
const role = (scope, kind, name) => scope.getByRole(kind, { name, exact: true });
const button = (scope, name) => role(scope, 'button', name);
const desktop = { width: 1200, height: 820 };

async function verify(page) {
  const folder = path.join(root, '터미널 출력');
  fs.mkdirSync(folder);
  const settings = role(page, 'dialog', '화면 설정');
  const directory = role(settings, 'textbox', '출력 파일 기본 폴더');
  const choose = button(settings, '폴더 선택');
  const clear = button(settings, '해제');
  const reset = button(settings, '터미널 기본값 복원');
  const active = page.locator('.terminal-panel:visible');
  const dialog = role(page, 'dialog', '터미널 출력 저장');
  const field = dialog.getByLabel('새 출력 파일 경로');
  const format = dialog.getByLabel('파일 형식');
  const save = button(dialog, '저장');
  const output = button(active, '출력 저장');
  const capture = (locator, name) => locator.screenshot({ path: path.join(root, 'output-folder-' + name + '.png') });
  async function openSettings() {
    await button(page, '화면 설정').click();
    await role(settings, 'tab', '터미널').click();
    assert.ok(await directory.evaluate(el => el.readOnly));
  }
  async function selectFolder(cancel = false) {
    await pickFolder(page, choose, folder, { cancel });
    await choose.click({ trial: true });
    assert.equal(await directory.inputValue(), folder);
    assert.equal(await settings.getByRole('alert').count(), 0);
  }
  async function closeSettings() {
    await button(settings, '닫기').click();
    await settings.waitFor({ state: 'detached' });
  }
  async function expectGenerated(extension) {
    const file = await field.inputValue();
    assert.equal(path.dirname(file), folder);
    const kind = extension === 'zip' ? 'session' : 'terminal';
    assert.match(path.basename(file), new RegExp('^stackport-' + kind + '-\\d{8}T\\d{9}Z\\.' + extension + '$'));
    assert.equal(fs.existsSync(file), false);
    return file;
  }
  async function record(events) {
    await output.click();
    await button(dialog, '시간 로그').click();
    if (events) await role(dialog, 'checkbox', '명령 제출 기록').check();
    await button(dialog, '기록 시작').click();
    const recording = button(active, '기록 중');
    await recording.waitFor();
    await active.locator('.xterm-helper-textarea').focus();
    const text = events ? 'SP-SESSION' : 'SP-LOG';
    await page.keyboard.insertText('echo ' + text);
    await page.keyboard.press('Enter');
    await active.locator('.xterm-rows > div').filter({ hasText: new RegExp('^' + text + '\\s*$') }).first().waitFor();
    await recording.click();
    await button(dialog, '기록 중지').click();
    await dialog.locator('.terminal-log-review').filter({ hasText: text }).waitFor();
    return expectGenerated(events ? 'zip' : 'log');
  }

  await page.emulateMedia({ colorScheme: 'light' });
  await page.setViewportSize(desktop);
  await openSettings();
  assert.equal(await directory.inputValue(), '');
  await selectFolder();
  await selectFolder(true);
  await capture(settings, 'settings');
  await closeSettings();
  await page.reload();
  await openSettings();
  assert.equal(await directory.inputValue(), folder);
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.setViewportSize({ width: 360, height: 380 });
  await page.waitForFunction(() => document.documentElement.dataset.colorScheme === 'dark');
  await clear.scrollIntoViewIfNeeded();
  const panel = role(settings, 'tabpanel', '터미널');
  assert.ok(await panel.evaluate(el => el.scrollWidth <= el.clientWidth + 1 && el.scrollTop > 0));
  for (const control of [directory, choose, clear, reset]) {
    assert.ok(await control.evaluate(el => {
      const rect = el.getBoundingClientRect();
      const area = el.closest('[role="tabpanel"],dialog').getBoundingClientRect();
      return rect.width > 0 && rect.left >= area.left && rect.right <= area.right &&
        rect.top >= area.top && rect.bottom <= Math.min(innerHeight, area.bottom);
    }), 'Folder controls and reset should fit in a small window.');
  }
  await capture(settings, 'narrow');
  await closeSettings();
  await page.setViewportSize(desktop);
  await page.emulateMedia({ colorScheme: 'light' });
  await button(page, '터미널').click();
  await button(page, 'CMD 열기').click();
  await active.locator('.xterm-rows > div').filter({ hasText: />\s*$/ }).first().waitFor();
  await output.click();
  const txt = await expectGenerated('txt');
  await format.selectOption('ansi');
  assert.equal(await expectGenerated('ansi'), txt.replace(/\.txt$/, '.ansi'));
  await field.fill('');
  await format.selectOption('txt');
  assert.equal(await field.inputValue(), '');
  assert.ok(await save.isDisabled());
  const draft = path.join(folder, '직접 입력.txt');
  await field.fill(draft);
  await button(dialog, '시간 로그').click();
  await button(dialog, '화면과 스크롤백').click();
  assert.equal(await field.inputValue(), draft);
  await button(dialog, '취소').click();

  const log = await record(false);
  await page.waitForFunction(() => {
    const input = document.querySelector('.terminal-output-body .file-input input');
    return input && input.scrollLeft + input.clientWidth >= input.scrollWidth - 1;
  });
  await capture(dialog, 'log');
  await button(dialog, '화면과 스크롤백').click();
  await expectGenerated('txt');
  await field.fill(draft);
  await button(dialog, '시간 로그').click();
  assert.equal(await field.inputValue(), log);
  assert.deepEqual(fs.readdirSync(folder), []);
  await save.click();
  await dialog.waitFor({ state: 'detached' });
  assert.match(fs.readFileSync(log, 'utf8'), /\] SP-LOG\r?\n/);
  const zip = await record(true);
  await save.click();
  await dialog.waitFor({ state: 'detached' });
  assert.equal(fs.readFileSync(zip).readUInt32LE(), 0x04034b50);
  assert.deepEqual(fs.readdirSync(folder).sort(), [path.basename(log), path.basename(zip)].sort());
  assert.doesNotMatch(await page.evaluate(() => JSON.stringify(localStorage)), /직접 입력|SP-LOG|SP-SESSION|stackport-(session|terminal)-\d{8}T/);

  await openSettings();
  await clear.click();
  assert.equal(await directory.inputValue(), '');
  await closeSettings();
  await output.click();
  assert.equal(await field.inputValue(), '');
  assert.ok(await save.isDisabled());
  await button(dialog, '취소').click();
  await openSettings();
  await selectFolder();
  await reset.click();
  assert.equal(await directory.inputValue(), '');
  await closeSettings();
  page.once('dialog', prompt => prompt.accept());
  await button(page, 'CMD 1 터미널 닫기').click();
  await role(page, 'tab', 'CMD 1').waitFor({ state: 'detached' });
  await page.reload();
  await openSettings();
  assert.equal(await directory.inputValue(), '');
  await closeSettings();
}

async function main() {
  assert.equal(process.platform, 'win32');
  assert.ok(root && /^[a-z]:[\\/]/i.test(root) && path.resolve(root) !== path.parse(root).root);
  assert.ok(/^http:\/\/127\.0\.0\.1:\d+$/.test(process.env.STACKPORT_CDP_URL));
  const browser = await chromium.connectOverCDP(process.env.STACKPORT_CDP_URL);
  try {
    const page = browser.contexts().flatMap(context => context.pages())[0];
    page.setDefaultTimeout(15000);
    const errors = [];
    page.on('pageerror', error => errors.push(String(error)));
    await page.waitForFunction(() => typeof window.__TAURI_INTERNALS__?.invoke === 'function');
    const runtime = await page.evaluate(() => window.__TAURI_INTERNALS__.invoke('get_runtime_info'));
    const data = path.relative(fs.realpathSync.native(root), fs.realpathSync.native(runtime.data_directory));
    assert.ok(data && !path.isAbsolute(data) && data !== '..' && !data.startsWith('..' + path.sep));
    try { await verify(page); }
    catch (error) {
      await page.screenshot({ path: path.join(root, 'output-folder-failure.png') }).catch(() => {});
      throw error;
    }
    assert.deepEqual(errors, []);
    console.log('Terminal output folder picker, cancellation, persistence, drafts, log/ZIP exports, clear and reset passed.');
  } finally { await browser.close(); }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
