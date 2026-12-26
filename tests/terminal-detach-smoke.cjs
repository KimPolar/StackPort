// Run only against a disposable Windows workspace and WebView2 profile.
const { chromium } = require(process.env.STACKPORT_PLAYWRIGHT_PATH || 'playwright');
const assert = require('node:assert/strict');
const run = require('node:util').promisify(require('node:child_process').execFile);
const fs = require('node:fs');
const path = require('node:path');
const { setTimeout: pause } = require('node:timers/promises');
const root = process.env.STACKPORT_TEST_ROOT;
const role = (scope, kind, name) => scope.getByRole(kind, { name, exact: true });
const button = (scope, name) => role(scope, 'button', name);
const pages = browser => browser.contexts().flatMap(context => context.pages());
const row = (scope, pattern) => scope.locator('.xterm-rows > div').filter({ hasText: pattern }).last();
const capture = (page, name) => page.screenshot({ path: path.join(root, 'terminal-detach' + name + '.png') });

// Exercise the title-bar X independently of the app's return buttons. Inspect
// only top-level windows on the disposable app's threads. Never send global keys.
async function closeNativeWindow(target) {
  assert.ok(target === 'main' || target === 'detached');
  assert.ok(/^[1-9]\d*$/.test(process.env.STACKPORT_TEST_WINDOW_PID));
  assert.equal(process.env.STACKPORT_TEST_APP_EXE, path.join(root, 'stackport.exe'));
  const powershell = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  await run(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', String.raw`
$ErrorActionPreference = 'Stop'
$app = Get-Process -Id ([int]$env:STACKPORT_TEST_WINDOW_PID)
if ($app.Path -ne $env:STACKPORT_TEST_APP_EXE) { throw 'Invalid isolated StackPort process' }
Add-Type -TypeDefinition @'
using System;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
public static class DetachedWindowTest {
  delegate bool Callback(IntPtr hwnd, IntPtr param);
  [DllImport("user32.dll")] static extern bool EnumThreadWindows(int thread, Callback cb, IntPtr param);
  [DllImport("user32.dll")] static extern int GetWindowThreadProcessId(IntPtr hwnd, out int pid);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hwnd);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetWindowText(IntPtr hwnd, StringBuilder title, int size);
  [DllImport("user32.dll")] static extern bool PostMessage(IntPtr hwnd, int msg, IntPtr w, IntPtr l);
  static bool Matches(IntPtr hwnd, int pid, bool main) {
    int owner;
    GetWindowThreadProcessId(hwnd, out owner);
    if (owner != pid || !IsWindowVisible(hwnd)) return false;
    var title = new StringBuilder(256);
    GetWindowText(hwnd, title, title.Capacity);
    return main ? title.ToString() == "StackPort" :
      title.ToString().EndsWith("CMD 1 \u2014 StackPort", StringComparison.Ordinal);
  }
  public static void Close(Process app, bool main) {
    IntPtr window = IntPtr.Zero;
    int count = 0;
    foreach (ProcessThread thread in app.Threads) {
      EnumThreadWindows(thread.Id, (hwnd, param) => {
        if (Matches(hwnd, app.Id, main)) { window = hwnd; count++; }
        return true;
      }, IntPtr.Zero);
    }
    if (count != 1 || app.HasExited || !Matches(window, app.Id, main))
      throw new InvalidOperationException("Expected exactly one matching StackPort test window");
    if (!PostMessage(window, 0x0010, IntPtr.Zero, IntPtr.Zero))
      throw new InvalidOperationException("Could not post WM_CLOSE");
  }
}
'@
[DetachedWindowTest]::Close($app, ($env:STACKPORT_TEST_CLOSE_TARGET -eq 'main'))
`], { windowsHide: true, timeout: 12000, env: { ...process.env, STACKPORT_TEST_CLOSE_TARGET: target } });
}

async function command(page, text) {
  await page.keyboard.insertText(text);
  await page.keyboard.press('Enter');
}

async function probe(page, scope, n, phase) {
  await scope.locator('.xterm-helper-textarea').focus();
  await command(page, 'echo SP-%SP_WINDOW%-' + phase);
  // A submitted command cannot match this row until CMD expands its private variable.
  await row(scope, new RegExp('^SP-' + n + '-' + phase + '\\s*$')).waitFor();
}

async function verify(browser, page, errors) {
  const grid = page.locator('.terminal-grid');
  const active = grid.locator('.terminal-cell[data-active="true"]:visible');
  const first = grid.locator('.terminal-cell[data-slot="0"]:visible');
  const second = grid.locator('.terminal-cell[data-slot="1"]:visible');
  const tab = n => role(page, 'tab', 'CMD ' + n);
  const detach = pane => button(pane, '별도 창으로 분리');
  const focus = pane => button(pane, '창으로 이동');
  const back = scope => button(scope, '탭으로 복귀');
  const tokens = new Set();
  const inputs = [];

  async function openWindow(n = 1) {
    const pane = n === 1 ? first : second;
    await tab(n).click();
    const existing = new Set(pages(browser));
    await detach(pane).click();
    // A native WebView is a separate CDP target, not necessarily a popup of this page.
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
      const win = pages(browser).find(candidate => !existing.has(candidate) &&
        candidate.url().includes('#terminal-window='));
      if (!win) { await pause(100); continue; }
      win.setDefaultTimeout(15000);
      win.on('pageerror', error => errors.push(String(error)));
      const url = new URL(win.url());
      assert.equal(url.origin, new URL(page.url()).origin);
      assert.match(url.hash, /^#terminal-window=[0-9a-f]{32}$/);
      assert.equal(tokens.has(url.hash), false, 'A previous detached window could receive the new stream');
      tokens.add(url.hash);
      await focus(pane).waitFor();
      await back(pane).waitFor();
      await pane.locator('.xterm-screen').waitFor({ state: 'hidden' });
      await focus(pane).click();
      const terminal = win.locator('.detached-terminal');
      await terminal.getByLabel('터미널 입력', { exact: true }).waitFor({ state: 'attached' });
      await back(terminal).waitFor();
      assert.equal(await win.locator('.app-shell').count(), 0);
      return win;
    }
    assert.fail('Detached WebView2 target did not appear');
  }

  async function reattach(win, close) {
    await Promise.all([win.waitForEvent('close'), close()]);
    await detach(first).waitFor();
    await first.locator('.xterm-screen').waitFor();
    assert.equal(await grid.locator('.terminal-cell:visible').count(), 2);
    for (const input of inputs) assert.ok(await input.evaluate(el => el.isConnected), 'Recreated a main terminal');
  }

  async function fullscreen(target) {
    await target.keyboard.press('F11');
    await button(target, '전체 화면 종료').click();
    await button(target, '전체 화면').waitFor();
  }

  await page.setViewportSize({ width: 1440, height: 920 });
  await button(page, '터미널').click();
  for (let n = 1; n <= 2; n++) {
    await button(page, 'CMD 열기').click();
    await page.getByRole('tab', { name: 'CMD ' + n, exact: true, selected: true }).waitFor();
    await row(active, />\s*$/).waitFor();
    const input = await active.locator('.xterm-helper-textarea').elementHandle();
    inputs.push(input);
    await input.focus();
    await command(page, 'set "SP_WINDOW=' + n + '"');
    await probe(page, active, n, 'READY');
    if (n === 1) await fullscreen(page);
  }
  await tab(1).click();
  await role(page, 'combobox', '터미널 배치').selectOption('side');
  await second.locator('.xterm-screen').waitFor();
  await first.locator('.xterm-screen').click();
  await command(page, 'for /l %i in (1,1,90) do @echo SP-%SP_WINDOW%-LINE-%i');
  await row(first, /^SP-1-LINE-90\s*$/).waitFor();
  assert.equal(await row(first, /^SP-1-LINE-1\s*$/).count(), 0);

  const win = await openWindow();
  await win.setViewportSize({ width: 1060, height: 700 });
  await row(win, /^SP-1-LINE-90\s*$/).waitFor();
  await win.locator('.xterm-helper-textarea').focus();
  for (let i = 0; i < 6; i++) await win.keyboard.press('Shift+PageUp');
  await row(win, /^SP-1-LINE-1\s*$/).waitFor();
  for (let i = 0; i < 6; i++) await win.keyboard.press('Shift+PageDown');
  await row(win, /^SP-1-LINE-90\s*$/).waitFor();
  const ipc = await win.evaluate(() => Promise.race([
    window.__TAURI_INTERNALS__.invoke('get_runtime_info').then(() => 'allowed', () => 'denied'),
    new Promise(resolve => setTimeout(() => resolve('timeout'), 5000)),
  ]));
  assert.equal(ipc, 'denied', 'The detached terminal must reject general workspace IPC access');

  // Simulate a paste event without reading or replacing the system clipboard.
  await win.locator('.xterm-helper-textarea').evaluate(input => {
    const data = new DataTransfer();
    data.setData('text/plain', 'echo SP-CANCELLED\r\necho SP-CANCELLED\r\n');
    input.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: data }));
  });
  const paste = role(win, 'dialog', '터미널 붙여넣기 확인');
  await button(paste, '취소').click();
  await paste.waitFor({ state: 'hidden' });
  await probe(win, win, 1, 'DETACHED');
  assert.doesNotMatch(await win.locator('.xterm-rows').innerText(), /SP-CANCELLED/);
  await second.locator('.xterm-screen').click();
  await probe(page, second, 2, 'OTHER');
  assert.doesNotMatch(await second.locator('.xterm-rows').innerText(), /DETACHED/);
  assert.doesNotMatch(await win.locator('.xterm-rows').innerText(), /OTHER/);
  await capture(page, '-workspace');
  await focus(first).click();
  await win.locator('.xterm-helper-textarea').focus();
  await fullscreen(win);

  const screen = win.locator('.xterm-screen');
  const original = await screen.boundingBox();
  await win.setViewportSize({ width: 650, height: 460 });
  await win.waitForFunction(({ width, height }) => {
    const rect = document.querySelector('.xterm-screen').getBoundingClientRect();
    return rect.width < width && rect.height < height && rect.width > 0 && rect.height > 0 &&
      rect.right <= innerWidth + 1 && rect.bottom <= innerHeight + 1;
  }, original);
  await probe(win, win, 1, 'RESIZED');
  await win.setViewportSize({ width: 1060, height: 700 });
  await command(win, 'cls');
  await command(win, 'ver');
  await command(win, 'set "SP_WINDOW=3"');
  await probe(win, win, 3, 'WINDOW');
  await capture(win, '');
  await reattach(win, () => back(win).click());
  await row(first, /^SP-3-WINDOW\s*$/).waitFor();
  await first.locator('.xterm-screen').click();
  await probe(page, first, 3, 'RETURN');

  const reopened = await openWindow();
  await row(reopened, /^SP-3-RETURN\s*$/).waitFor();
  await probe(reopened, reopened, 3, 'REOPEN');
  await reattach(reopened, () => back(first).click());
  await row(first, /^SP-3-REOPEN\s*$/).waitFor();
  await first.locator('.xterm-screen').click();
  await probe(page, first, 3, 'RESTORED');

  // Leave a partial command on the line. Closing the child must neither
  // submit nor erase it, and the original CMD must expand the same variable.
  await page.keyboard.insertText('echo SP-%SP_WINDOW%-');
  const pending = /%SP_WINDOW%-\s*$/;
  await row(first, pending).waitFor();
  const native = await openWindow();
  await row(native, pending).waitFor();
  await reattach(native, () => closeNativeWindow('detached'));
  await row(first, pending).waitFor();
  await first.locator('.xterm-helper-textarea').focus();
  await command(page, 'echo NATIVE');
  await row(first, /^SP-3-echo\s+NATIVE\s*$/).waitFor();
  await second.locator('.xterm-screen').click();
  await probe(page, second, 2, 'UNTOUCHED');

  const left = await openWindow(1);
  const right = await openWindow(2);
  await row(left, /^SP-3-echo\s+NATIVE\s*$/).waitFor();
  await row(right, /^SP-2-UNTOUCHED\s*$/).waitFor();
  await probe(right, right, 2, 'RIGHT');
  await focus(first).click();
  await probe(left, left, 3, 'LEFT');
  assert.doesNotMatch(await right.locator('.xterm-rows').innerText(), /-LEFT/);
  assert.doesNotMatch(await left.locator('.xterm-rows').innerText(), /-RIGHT/);
  await Promise.all([
    right.waitForEvent('close'),
    page.waitForEvent('dialog').then(async prompt => {
      const message = prompt.message();
      if (/CMD 2 터미널/.test(message)) await prompt.accept();
      else await prompt.dismiss();
      assert.match(message, /CMD 2 터미널/);
    }),
    button(page, 'CMD 2 터미널 닫기').click(),
  ]);
  await tab(2).waitFor({ state: 'detached' });
  await tab(1).waitFor();
  assert.equal(left.isClosed(), false);
  await focus(first).click();
  await probe(left, left, 3, 'SURVIVED');
  for (const input of inputs) await input.dispose();

  // Confirmation counts the remaining live terminal even while its renderer is detached.
  const [exit] = await Promise.all([page.waitForEvent('dialog'), closeNativeWindow('main')]);
  const message = exit.message();
  if (!/열린 터미널 1개/.test(message)) await exit.dismiss();
  assert.match(message, /열린 터미널 1개/);
  await Promise.all([left.waitForEvent('close'), page.waitForEvent('close'), exit.accept()]);
}

async function main() {
  assert.equal(process.platform, 'win32');
  assert.ok(root && /^[a-z]:[\\/]/i.test(root) && path.resolve(root) !== path.parse(root).root);
  assert.ok(/^http:\/\/127\.0\.0\.1:\d+$/.test(process.env.STACKPORT_CDP_URL));
  const browser = await chromium.connectOverCDP(process.env.STACKPORT_CDP_URL);
  try {
    const [page] = pages(browser);
    page.setDefaultTimeout(15000);
    const errors = [];
    page.on('pageerror', error => errors.push(String(error)));
    await page.waitForFunction(() => typeof window.__TAURI_INTERNALS__?.invoke === 'function');
    const runtime = await page.evaluate(() => window.__TAURI_INTERNALS__.invoke('get_runtime_info'));
    const data = path.relative(fs.realpathSync.native(root), fs.realpathSync.native(runtime.data_directory));
    assert.ok(data && !path.isAbsolute(data) && data !== '..' && !data.startsWith('..' + path.sep));
    try { await verify(browser, page, errors); }
    catch (error) {
      await Promise.all(pages(browser).map((target, n) => capture(target, '-failure-' + n).catch(() => {})));
      throw error;
    }
    assert.deepEqual(errors, []);
    console.log('CMD scrollback, private input, paste review, IPC, fullscreen, resize, reattachment, WM_CLOSE, simultaneous windows and confirmed shutdown passed.');
  } finally { await browser.close(); }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
