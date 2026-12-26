// Windows only. Use a fresh, isolated app and copies of Windows' signed tar.exe.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { chromium } = require(process.env.STACKPORT_PLAYWRIGHT_PATH || 'playwright');
const pickTool = require('./terminal-tool-picker.cjs');

const root = process.env.STACKPORT_TEST_ROOT;
const role = (scope, kind, name) => scope.getByRole(kind, { name, exact: true });
const button = (scope, name) => role(scope, 'button', name);
const checkbox = (scope, name) => role(scope, 'checkbox', name);
const desktop = { width: 1200, height: 820 };
const invoke = (page, name, args = {}) => page.evaluate(([command, input]) =>
  window.__TAURI_INTERNALS__.invoke(command, input), [name, args]);

async function verify(page) {
  await page.waitForFunction(() => typeof window.__TAURI_INTERNALS__?.invoke === 'function');
  const runtime = await invoke(page, 'get_runtime_info');
  const data = path.relative(root, runtime.data_directory);
  assert.ok(data && !path.isAbsolute(data) && data !== '..' && !data.startsWith('..' + path.sep));
  const fixture = path.join(root, '테스트 파일.exe');
  fs.copyFileSync(path.join(process.env.SystemRoot, 'System32', 'tar.exe'), fixture, fs.constants.COPYFILE_EXCL);
  const bytes = fs.readFileSync(fixture);
  const hash = createHash('sha256').update(bytes).digest('hex');
  const unsigned = path.join(root, 'unsigned.exe');
  fs.writeFileSync(unsigned, 'This is not a real executable.', { flag: 'wx' });
  const catalog = () => invoke(page, 'list_terminal_tools');
  const initial = await catalog();
  assert.equal(initial.catalog.active.length, 0);
  assert.ok(path.relative(runtime.data_directory, initial.directory) === 'terminal-tools');
  const assertNoSelection = () => assert.rejects(invoke(page, 'install_terminal_tool', { request: {
    revision: initial.revision, id: 'sptesttar', version: '1.0.0', dependencies: [], sha256: hash,
  }, confirmed: true }), /다시 선택/);
  await assertNoSelection();
  const local = role(page, 'dialog', '로컬 터미널');
  const tools = role(page, 'dialog', '도구 패키지');
  const active = page.locator('.terminal-panel:visible');
  const shell = role(local, 'combobox', '셸 종류');
  const rows = active.locator('.xterm-rows > div');
  const ready = () => rows.filter({ hasText: />\s*$/ }).first().waitFor();
  const screenshot = (locator, name) => locator.screenshot({ path: path.join(root, 'tools-' + name + '.png') });
  async function checkLayout(locator, name) {
    await screenshot(locator, name);
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.setViewportSize({ width: 360, height: 405 });
    await page.waitForFunction(() => document.documentElement.dataset.colorScheme === 'dark');
    await screenshot(locator, name + '-narrow');
    assert.ok(await locator.evaluate(dialog => {
      const footer = dialog.querySelector('.tools-footer');
      const body = dialog.querySelector('.tools-body');
      return [dialog, body, footer].every(el => el.clientWidth >= el.scrollWidth - 1)
        && body.clientHeight > 0 && footer.getBoundingClientRect().bottom <= innerHeight;
    }), name + ' should fit a narrow window');
    await page.setViewportSize(desktop);
    await page.emulateMedia({ colorScheme: 'light' });
  }
  async function open() {
    await button(page, '로컬 터미널 열기').click();
    await shell.selectOption('cmd');
    await button(local, '도구 패키지').click();
    await button(tools, '도구 설치').waitFor();
  }
  async function install(id, version, { update = false, dependency = false } = {}) {
    await pickTool(page, button(tools, update ? id + ' 업데이트' : '도구 설치'), fixture);
    const form = role(page, 'dialog', update ? '도구 업데이트' : '도구 설치');
    await form.waitFor();
    assert.equal(await form.locator('.tool-digest code').textContent(), hash);
    const name = form.getByLabel('명령 이름', { exact: true });
    const versionField = form.getByLabel('패키지 버전', { exact: true });
    if (update) {
      assert.equal(await name.inputValue(), id);
      assert.ok(await name.isDisabled());
      await versionField.fill('1.0.0+4');
      await form.getByText(/빌드 번호만 바꾸면 같은 버전/).waitFor();
      assert.ok(await checkbox(form, '설치 파일 확인').isDisabled());
    } else { await name.fill(id); }
    await versionField.fill(version);
    const checksum = form.getByLabel('배포처의 SHA-256 (선택)', { exact: true });
    await checksum.fill('0'.repeat(64));
    await form.getByRole('alert').waitFor();
    const ok = checkbox(form, '설치 파일 확인');
    assert.ok(await ok.isDisabled());
    await checksum.fill(hash.toUpperCase());
    if (dependency) {
      await button(form, '의존 도구 추가').click();
      assert.equal(await form.getByLabel('의존 도구 1', { exact: true }).inputValue(), 'sptestbase');
      await form.getByLabel('필요한 버전 1', { exact: true }).fill('^1.0');
    }
    const save = button(form, update ? '업데이트' : '설치');
    assert.ok(await save.isDisabled());
    await ok.check();
    if (dependency) await checkLayout(form, 'install');
    await save.click();
    await checkbox(tools, id + ' 사용').waitFor();
    const snapshot = await catalog();
    const installed = snapshot.catalog.active.find(tool => tool.id === id);
    assert.equal(installed.version, version);
    assert.equal(installed.sha256, hash);
    assert.deepEqual(fs.readFileSync(path.join(snapshot.directory, installed.folder, id + '.exe')), bytes);
    return snapshot;
  }
  async function confirm(name, accept = true) {
    page.once('dialog', dialog => accept ? dialog.accept() : dialog.dismiss());
    await button(tools, name).click();
  }
  async function send(text, expected) {
    await active.locator('.xterm-helper-textarea').focus();
    await page.keyboard.insertText(text);
    await page.keyboard.press('Enter');
    await rows.filter({ hasText: expected }).first().waitFor();
  }
  await page.emulateMedia({ colorScheme: 'light' });
  await page.setViewportSize(desktop);
  await button(page, '터미널').click();
  await open();
  await tools.getByText('설치된 도구가 없습니다', { exact: true }).waitFor();
  await checkLayout(tools, 'empty');
  await pickTool(page, button(tools, '도구 설치'), unsigned);
  await tools.getByRole('alert').waitFor();
  assert.equal((await catalog()).revision, initial.revision);
  await pickTool(page, button(tools, '도구 설치'), fixture);
  await button(role(page, 'dialog', '도구 설치'), '목록').click();
  await tools.waitFor();
  await assertNoSelection();
  assert.equal((await catalog()).revision, initial.revision);
  const before = await install('sptestbase', '1.0.0');
  await install('sptesttar', '1.0.0', { dependency: true });
  const upgraded = await install('sptestbase', '1.1.0', { update: true });
  await assert.rejects(invoke(page, 'verify_terminal_tools', {
    selection: { revision: before.revision, ids: ['sptestbase'] },
  }), /변경/);
  await checkbox(tools, 'sptesttar 사용').check();
  assert.ok(await checkbox(tools, 'sptestbase 사용').isChecked());
  assert.ok(await checkbox(tools, 'sptestbase 사용').isDisabled());
  await tools.getByText('선택 1개 · 의존 1개', { exact: true }).waitFor();
  await button(tools, 'sptesttar 검증').click();
  await tools.getByText(/서명 및 SHA-256이 일치합니다/).waitFor();
  await checkLayout(tools, 'installed');
  await confirm('sptestbase 삭제');
  await tools.getByRole('alert').filter({ hasText: /sptesttar/ }).waitFor();
  assert.equal((await catalog()).revision, upgraded.revision);
  await confirm('보관 버전 1.0.0 사용');
  await button(tools, '보관 버전 1.1.0 사용').waitFor();
  await button(tools, '이 탭에 적용').click();
  await local.getByText('1개 선택', { exact: true }).waitFor();
  await screenshot(local, 'selected');
  await button(local, '터미널 열기').click();
  await ready();
  await send('sptesttar --version', /^bsdtar /i);
  await send('for %I in (sptestbase.exe) do @if not "%~$PATH:I"=="" echo SP_DEP_AVAILABLE', /^SP_DEP_AVAILABLE\s*$/);
  await screenshot(active, 'cmd');
  await button(page, 'CMD 열기').click();
  await ready();
  await send('for %I in (sptesttar.exe) do @if "%~$PATH:I"=="" echo SP_NO_LEAK', /^SP_NO_LEAK\s*$/);
  for (const number of [2, 1]) {
    page.once('dialog', prompt => prompt.accept());
    await button(page, 'CMD ' + number + ' 터미널 닫기').click();
    await role(page, 'tab', 'CMD ' + number).waitFor({ state: 'detached' });
  }
  await open();
  await checkbox(tools, 'sptesttar 사용').waitFor();
  assert.equal(await checkbox(tools, 'sptesttar 사용').isChecked(), false);
  await confirm('sptesttar 삭제', false);
  assert.equal((await catalog()).catalog.active.length, 2);
  await confirm('sptesttar 삭제');
  await checkbox(tools, 'sptesttar 사용').waitFor({ state: 'detached' });
  await confirm('sptestbase 삭제');
  await tools.getByText('설치된 도구가 없습니다', { exact: true }).waitFor();
  const after = await catalog();
  assert.equal(after.cleanupPending, 0);
  assert.deepEqual(fs.readdirSync(after.directory).sort(), ['catalog.json', 'catalog.lock']);
  assert.deepEqual(fs.readFileSync(fixture), bytes);
}

async function main() {
  assert.ok(root && path.isAbsolute(root) && path.parse(root).root !== root && process.env.STACKPORT_CDP_URL);
  const browser = await chromium.connectOverCDP(process.env.STACKPORT_CDP_URL);
  try {
    const page = browser.contexts().flatMap(context => context.pages())[0];
    page.setDefaultTimeout(14000);
    const errors = [];
    page.on('pageerror', error => errors.push(String(error)));
    try { await verify(page); }
    catch (error) {
      await page.screenshot({ path: path.join(root, 'tools-failure.png') }).catch(() => {});
      console.error((await page.locator('dialog[open]').allInnerTexts()).join(' ').slice(-600));
      throw error;
    }
    assert.deepEqual(errors, []);
    console.log('Signed tool install, update, dependency, rollback, CMD launch, isolation and removal passed.');
  } finally { await browser.close(); }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
