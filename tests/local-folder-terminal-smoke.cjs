// Attach to a fresh Windows StackPort process and isolated WebView2 profile under STACKPORT_TEST_ROOT.
const { chromium } = require(process.env.STACKPORT_PLAYWRIGHT_PATH || 'playwright');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = process.env.STACKPORT_TEST_ROOT;
const role = (scope, kind, name) => scope.getByRole(kind, { name, exact: true });
const button = (scope, name) => role(scope, 'button', name);
const invoke = (page, name) => page.evaluate(key => window.__TAURI_INTERNALS__.invoke(key), name);

async function verifyFolderLaunch(page) {
  const work = fs.mkdtempSync(path.join(root, '로컬 탐색 '));
  const child = path.join(work, '한글 작업 폴더');
  fs.mkdirSync(child);
  fs.mkdirSync(path.join(child, '확인용 폴더'));
  await page.emulateMedia({ colorScheme: 'light' });
  await page.setViewportSize({ width: 1280, height: 820 });
  const tools = role(page, 'navigation', '작업 도구');
  const files = button(tools, '파일 탐색');
  const terminal = button(tools, '터미널');
  const local = role(page, 'region', '로컬 파일');
  const address = local.getByLabel('로컬 파일 경로', { exact: true });
  const launch = button(local, '이 폴더에서 터미널 열기');
  const dialog = role(page, 'dialog', '로컬 터미널');
  const directory = dialog.getByLabel('시작 폴더', { exact: true });
  const tabs = page.locator('.terminal-tabs [role="tab"]');

  async function review(listed, draft) {
    // Both paths exist. Only the directory backing the visible listing is authorized.
    await address.fill(draft);
    assert.equal(await address.inputValue(), draft);
    await launch.click();
    await dialog.waitFor();
    assert.equal(await page.locator('.tool-strip [aria-current="page"] span').first().textContent(), '터미널');
    assert.equal(await role(dialog, 'combobox', '셸 종류').inputValue(), 'powershell');
    assert.equal((await directory.inputValue()).toLowerCase(), listed.toLowerCase());
    assert.equal(await tabs.count(), 0);
  }

  await files.click();
  await address.fill(work);
  await address.press('Enter');
  const nested = button(local, path.basename(child));
  await nested.waitFor();
  await review(work, child);
  await button(dialog, '닫기').click();
  await dialog.waitFor({ state: 'hidden' });
  await nested.waitFor();
  assert.equal(await files.getAttribute('aria-current'), 'page');
  await terminal.click();
  await page.getByText('열린 터미널이 없습니다', { exact: true }).waitFor();
  assert.equal(await dialog.count(), 0);

  // Reviewing a folder from a secondary pane must not replace the primary database pane.
  const split = button(page, '화면 분할');
  const second = page.getByLabel('두 번째 도구', { exact: true });
  const panes = () => page.locator('#workspace-panes > .workspace-pane-slot:visible > div')
    .evaluateAll(nodes => nodes.map(node => node.id.replace('workspace-pane-', '')));
  await button(tools, '데이터베이스').click();
  await split.click();
  await second.selectOption('files');
  await nested.waitFor();
  await launch.click();
  await dialog.waitFor();
  assert.deepEqual(await panes(), ['workspace', 'terminal']);
  await button(dialog, '닫기').click();
  await nested.waitFor();
  assert.deepEqual(await panes(), ['workspace', 'files']);
  await split.click();

  // A second request after cancellation must use the newly visited folder.
  await files.click();
  await nested.click();
  await button(local, '확인용 폴더').waitFor();
  await launch.waitFor();
  await page.screenshot({ path: path.join(root, 'local-folder-launch.png') });
  await review(child, work);
  await dialog.screenshot({ path: path.join(root, 'local-folder-dialog.png') });
  await button(dialog, '터미널 열기').click();
  const selected = page.getByRole('tab', { name: 'PowerShell 1', exact: true, selected: true });
  await selected.waitFor();
  const active = page.locator('.terminal-panel:visible');
  await active.locator('.xterm-rows > div').filter({ hasText: />\s*$/ }).first().waitFor();
  await active.locator('.xterm-helper-textarea').focus();
  await page.keyboard.insertText("Write-Output ('SP_HERE<' + (Get-Location).Path + '>')");
  await page.keyboard.press('Enter');
  // The shell, not the test command or its prompt, supplies the full path.
  await page.waitForFunction(expected => {
    const rows = document.querySelectorAll('.terminal-panel:not([hidden]) .xterm-rows > div');
    const text = [...rows].map(row => row.textContent.replaceAll('\u00a0', ' ').trimEnd()).join('');
    return text.toLowerCase().includes('sp_here<' + expected.toLowerCase() + '>');
  }, child);
  const deadline = Date.now() + 15000;
  let record = await invoke(page, 'get_workspace_resume');
  while (record.state?.terminal_selection?.active_number !== 1 && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 100));
    record = await invoke(page, 'get_workspace_resume');
  }
  assert.equal(record.state?.terminal_selection?.active_number, 1);
  assert.deepEqual(record.state.terminal_selection.tabs, [
    { number: 1, pinned: false, launch: { kind: 'configured', shell: 'powershell' } },
  ]);
  assert.ok(!JSON.stringify(record).includes(path.basename(work)));

  await files.click();
  await button(local, '확인용 폴더').waitFor();
  await terminal.click();
  await selected.waitFor();
  assert.equal(await dialog.count(), 0);
  await button(page, '로컬 터미널 열기').click();
  assert.equal(await directory.inputValue(), '');
  await button(dialog, '닫기').click();
  await selected.waitFor();
  assert.equal(await tabs.count(), 1);
  page.once('dialog', prompt => prompt.accept());
  await button(page, 'PowerShell 1 터미널 닫기').click();
  await tabs.waitFor({ state: 'detached' });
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
    try { await verifyFolderLaunch(page); }
    catch (error) {
      await page.screenshot({ path: path.join(root, 'local-folder-failure.png') }).catch(() => {});
      console.error((await page.locator('dialog[open], .terminal-panel:visible .terminal-exit').allInnerTexts()).join(' ').slice(0, 600));
      throw error;
    }
    assert.deepEqual(errors, []);
    console.log('Local folder terminal review, cancellation, PowerShell working directory and clean resume passed.');
  } finally { await browser.close(); }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
