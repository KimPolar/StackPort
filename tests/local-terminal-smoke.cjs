// Start a fresh Windows app with isolated WebView2, HOME, USERPROFILE and HISTFILE under STACKPORT_TEST_ROOT.
const { chromium } = require(process.env.STACKPORT_PLAYWRIGHT_PATH || 'playwright');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = process.env.STACKPORT_TEST_ROOT;
const desktop = { width: 1280, height: 820 };
const role = (scope, kind, name) => scope.getByRole(kind, { name, exact: true });
const button = (scope, name) => role(scope, 'button', name);
const invoke = (page, name) => page.evaluate(key => window.__TAURI_INTERNALS__.invoke(key), name);

async function capture(page, dialog, stage) {
  for (const narrow of [false, true]) {
    if (narrow) await page.setViewportSize({ width: 365, height: 410 });
    const name = 'local-terminal-' + stage + (narrow ? '-narrow' : '');
    await dialog.screenshot({ path: path.join(root, name + '.png') });
    assert.ok(await dialog.evaluate(el => {
      const rect = el.getBoundingClientRect();
      const body = el.querySelector('.local-terminal-body');
      const action = el.querySelector('.local-terminal-footer button:last-child').getBoundingClientRect();
      return rect.top >= 0 && rect.left >= 0 && rect.bottom <= innerHeight && rect.right <= innerWidth &&
        el.scrollWidth <= el.clientWidth + 1 && body.scrollWidth <= body.clientWidth + 1 &&
        body.clientHeight > 0 && action.top > rect.top && action.bottom < rect.bottom;
    }), name + ' must fit without horizontal scrolling and keep the action visible');
  }
  await page.setViewportSize(desktop);
}

async function verifyLocal(page) {
  const work = fs.mkdtempSync(path.join(root, '로컬 작업 ').replace(/^[a-z]:/, drive => drive.toUpperCase()));
  const bin = path.join(work, '도구 경로');
  fs.mkdirSync(bin);
  const suffix = path.basename(work).slice(-6).toUpperCase();
  const data = 'lines-' + suffix + '.txt';
  const lookup = 'probe-' + suffix + '.txt';
  const variable = 'SP_SCOPE_' + suffix;
  const value = 'SP_LOCAL_' + suffix;
  fs.writeFileSync(path.join(work, data), 'other line\nSP_MATCH_' + suffix + '\n', { flag: 'wx' });
  fs.writeFileSync(path.join(bin, lookup), 'PATH lookup only\n', { flag: 'wx' });
  const gitPath = '/' + work[0].toLowerCase() + work.slice(2).replaceAll('\\', '/');

  await page.emulateMedia({ colorScheme: 'light' });
  await page.setViewportSize(desktop);
  await button(page, '터미널').click();
  await page.getByText('열린 터미널이 없습니다', { exact: true }).waitFor();
  for (const name of ['PowerShell 열기', 'CMD 열기', 'SSH 연결']) assert.ok(await button(page, name).isEnabled());
  const open = button(page, '로컬 터미널 열기');
  const dialog = role(page, 'dialog', '로컬 터미널');
  const shell = role(dialog, 'combobox', '셸 종류');
  const environment = button(dialog, '환경 변수·PATH');
  const field = name => dialog.getByLabel(name, { exact: true });
  const start = button(dialog, '터미널 열기');
  const manager = role(page, 'dialog', '터미널 탭 관리');
  const tab = name => role(page, 'tab', name);
  const selected = name => page.getByRole('tab', { name, exact: true, selected: true }).waitFor();
  const active = page.locator('.terminal-panel:visible');
  const input = active.locator('.xterm-helper-textarea');
  const row = hasText => active.locator('.xterm-rows > div').filter({ hasText }).first();
  async function send(command) {
    await input.focus();
    await page.keyboard.insertText(command);
    await page.keyboard.press('Enter');
  }
  async function output(command, text) {
    await send(command);
    await row(new RegExp('^' + text.replaceAll('.', '\\.') + '\\s*$')).waitFor();
  }
  async function cwd(command, expected) {
    await send(command);
    // Paths containing wide characters may wrap to a second terminal row.
    await page.waitForFunction(path => {
      const rows = document.querySelectorAll('.terminal-panel:not([hidden]) .xterm-rows > div');
      const text = [...rows].map(row => row.textContent.replaceAll('\u00a0', ' ').trimEnd()).join('');
      return text.toLowerCase().includes('sp_pwd=' + path.toLowerCase());
    }, expected);
  }
  async function close(name) {
    page.once('dialog', prompt => prompt.accept());
    await button(page, name + ' 터미널 닫기').click();
    await tab(name).waitFor({ state: 'detached' });
  }
  async function convert(from, to) {
    await field('변환할 경로').fill(from);
    await button(dialog, '변환').click();
    assert.equal(await field('변환 결과').inputValue(), to);
  }
  async function expand(control) {
    if (await control.getAttribute('aria-expanded') !== 'true') await control.click();
  }

  await open.click();
  await shell.waitFor();
  const options = await shell.locator('option').evaluateAll(items => items.map(item => item.value));
  for (const kind of ['powershell', 'cmd', 'git-bash', 'wsl', 'custom']) assert.ok(options.includes(kind));
  // Verify the catalog without starting any of the user's distributions.
  const { wslDistributions } = await invoke(page, 'local_terminal_catalog');
  assert.equal(await shell.locator('option[value=wsl]').isDisabled(), !wslDistributions.length);
  if (wslDistributions.length) {
    await shell.selectOption('wsl');
    const distro = role(dialog, 'combobox', 'WSL 배포판');
    assert.equal(await distro.locator('option').count(), wslDistributions.length + 1);
    assert.ok(await start.isDisabled());
    assert.equal(await environment.count(), 0);
    await distro.selectOption({ index: 1 });
    assert.ok(await start.isEnabled());
  }
  await shell.selectOption('custom');
  assert.ok(await button(dialog, '실행 파일 선택').isEnabled());
  assert.ok(await role(dialog, 'checkbox', '실행 파일 확인').isDisabled());
  assert.ok(await start.isDisabled());
  await shell.selectOption('git-bash');
  await expand(button(dialog, '경로 변환'));
  const format = role(dialog, 'combobox', '경로 형식');
  // Converting WSL paths does not depend on WSL being installed.
  await format.selectOption('wsl');
  await convert(work, '/mnt' + gitPath);
  await convert('/mnt' + gitPath, work);
  await format.selectOption('git-bash');
  await convert(work, gitPath);
  await capture(page, dialog, 'paths');
  await convert(gitPath, work);
  await button(dialog, '시작 폴더로 사용').click();
  assert.equal(await field('시작 폴더').inputValue(), work);
  await start.click();
  await selected('Git Bash 1');
  await row(/\$\s*$/).waitFor();
  await output("printf '%s%s\\n' SP_BASH_ READY", 'SP_BASH_READY');
  await cwd("printf 'SP_PWD=%s\\n' \"$(pwd)\"", gitPath);
  await output('ls -1', data);
  await output("grep '^SP_MATCH_' " + data, 'SP_MATCH_' + suffix);
  await active.screenshot({ path: path.join(root, 'local-terminal-git-bash.png') });

  await open.click();
  await shell.selectOption('cmd');
  await field('시작 폴더').fill(work);
  await expand(environment);
  await button(dialog, '환경 변수 추가').click();
  await field('환경 변수 1 이름').fill(variable);
  await field('환경 변수 1 값').fill(value);
  await button(dialog, 'PATH 추가').click();
  await field('PATH 1').fill(bin);
  await capture(page, dialog, 'environment');
  await start.click();
  await selected('CMD 2');
  await row(/>\s*$/).waitFor();
  await cwd('echo SP_PWD=%CD%', work);
  await output('echo %' + variable + '%', value);
  // Resolve a unique text file through CMD's PATH modifier without running anything from the added directory.
  const find = 'for %I in (' + lookup + ') do @if ';
  await output(find + 'not "%~$PATH:I"=="" echo SP_PATH_OK', 'SP_PATH_OK');

  await button(page, 'CMD 열기').click();
  await selected('CMD 3');
  await row(/>\s*$/).waitFor();
  await output('if not defined ' + variable + ' echo SP_ENV_CLEAR', 'SP_ENV_CLEAR');
  await output('if not exist ' + data + ' echo SP_CWD_CLEAR', 'SP_CWD_CLEAR');
  await output(find + '"%~$PATH:I"=="" echo SP_PATH_CLEAR', 'SP_PATH_CLEAR');
  // Inspect the same snapshot that passes the debounced save check.
  const deadline = Date.now() + 15000;
  let record = await invoke(page, 'get_workspace_resume');
  while (record.state?.terminal_selection?.active_number !== 3 && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 100));
    record = await invoke(page, 'get_workspace_resume');
  }
  assert.equal(record.state?.terminal_selection?.active_number, 3);
  assert.deepEqual(record.state.terminal_selection.tabs, [
    { number: 1, pinned: false, launch: { kind: 'configured', shell: 'git-bash' } },
    { number: 2, pinned: false, launch: { kind: 'configured', shell: 'cmd' } },
    { number: 3, pinned: false, launch: { kind: 'local', shell: 'cmd' } },
  ]);
  const markers = [path.basename(work), path.basename(bin), variable, value];
  assert.ok(markers.every(marker => !JSON.stringify(record).includes(marker)));
  assert.ok(await page.evaluate(markers => {
    const stored = JSON.stringify([localStorage, sessionStorage]);
    return markers.every(marker => !stored.includes(marker));
  }, markers));

  for (const [name, kind] of [['CMD 2', 'cmd'], ['Git Bash 1', 'git-bash']]) {
    await close(name);
    await button(page, '터미널 탭 관리').click();
    await button(manager, name + ' 다시 열기').click();
    await dialog.waitFor();
    assert.equal(await shell.inputValue(), kind);
    await expand(environment);
    const values = await dialog.locator('input, textarea').evaluateAll(items => items.map(item => item.value));
    assert.ok([variable, value, bin].every(marker => !values.some(text => text.includes(marker))));
    await button(dialog, '닫기').click();
    await dialog.waitFor({ state: 'hidden' });
    await selected('CMD 3');
    assert.equal(await tab(name).count(), 0);
  }
  assert.equal(await role(page, 'tablist', '터미널 목록').getByRole('tab').count(), 1);
  await close('CMD 3');
}

async function main() {
  assert.ok(root && /^[a-z]:[\\/]/i.test(root) && path.resolve(root) !== path.parse(root).root && process.env.STACKPORT_CDP_URL);
  const browser = await chromium.connectOverCDP(process.env.STACKPORT_CDP_URL);
  try {
    const page = browser.contexts().flatMap(context => context.pages())[0];
    page.setDefaultTimeout(15000);
    const errors = [];
    page.on('pageerror', error => errors.push(String(error)));
    await page.waitForFunction(() => typeof window.__TAURI_INTERNALS__?.invoke === 'function');
    const runtime = await invoke(page, 'get_runtime_info');
    const data = path.relative(root, runtime.data_directory);
    assert.ok(!path.isAbsolute(data) && data !== '..' && !data.startsWith('..' + path.sep));
    try { await verifyLocal(page); }
    catch (error) {
      await page.screenshot({ path: path.join(root, 'local-terminal-failure.png') }).catch(() => {});
      console.error((await page.locator('dialog[open], .terminal-panel:visible .terminal-exit').allInnerTexts()).join(' ').slice(0, 600));
      throw error;
    }
    assert.deepEqual(errors, []);
    console.log('Git Bash tools, Windows/Git Bash/WSL path conversion, CMD environment isolation and clean reopen passed.');
  } finally { await browser.close(); }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
