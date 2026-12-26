// Use only a disposable Windows app. The launcher must stop it after this test,
// which ends with the test window in the notification area. No keys are sent to Windows.
const { chromium } = require(process.env.STACKPORT_PLAYWRIGHT_PATH || 'playwright');
const assert = require('node:assert/strict');
const path = require('node:path');

const root = process.env.STACKPORT_TEST_ROOT;
const url = process.env.STACKPORT_CDP_URL;
const pid = Number(process.env.STACKPORT_TEST_WINDOW_PID);

async function main() {
  assert.ok(root && path.isAbsolute(root) && path.dirname(root) !== root && Number.isSafeInteger(pid) && pid > 0);
  assert.equal(process.env.STACKPORT_TEST_APP_EXE, path.join(root, 'stackport.exe'));
  assert.equal(new URL(url).hostname, '127.0.0.1');
  const browser = await chromium.connectOverCDP(url);
  try {
    const page = browser.contexts().flatMap(context => context.pages())[0];
    page.setDefaultTimeout(12000);
    const invoke = (name, args = {}) => page.evaluate(([key, params]) =>
      window.__TAURI_INTERNALS__.invoke(key, params), [name, args]);
    const visible = () => invoke('plugin:window|is_visible', { label: 'main' });
    const tray = () => invoke('plugin:tray|get_by_id', { id: 'stackport-quick-terminal' });
    await page.getByRole('navigation', { name: '작업 도구' }).waitFor();
    const runtime = await invoke('get_runtime_info');
    const data = path.relative(root, runtime.data_directory);
    assert.ok(data && !path.isAbsolute(data) && data !== '..' && !data.startsWith('..' + path.sep));

    assert.ok(await visible());
    assert.equal(await tray(), null);
    await assert.rejects(invoke('hide_quick_terminal'), /빠른 터미널/);
    assert.ok(await visible());
    await page.keyboard.press('Control+Backquote');
    const header = page.getByRole('region', { name: '빠른 터미널', exact: true });
    await header.waitFor();
    const shortcut = header.getByRole('button', { name: '전역 단축키' });
    assert.equal(await shortcut.getAttribute('aria-pressed'), 'false');
    if (process.env.STACKPORT_TEST_REGISTER_SHORTCUT === '1') {
      // Opt in just for the duration of this check. A conflict must not displace the other owner's key.
      try {
        await shortcut.click();
        await page.waitForFunction(() => document.querySelector('[aria-label="전역 단축키"][aria-pressed="true"], [role="alert"]'));
        if (await shortcut.getAttribute('aria-pressed') === 'true') {
          await shortcut.click();
          await page.waitForFunction(() => document.querySelector('[aria-label="전역 단축키"][aria-pressed="false"]:enabled'));
          console.log('Temporary Windows shortcut registered and unregistered.');
        } else {
          assert.match(await page.getByRole('alert').innerText(), /Ctrl\+Alt\+T.*사용 중/);
          console.log('Existing shortcut owner retained.');
        }
      } finally {
        await invoke('set_quick_shortcut', { enabled: false });
      }
    }
    const hide = header.getByRole('button', { name: '트레이로 숨기기' });
    await hide.evaluate(el => el.click());
    const deadline = Date.now() + 10000;
    while (await visible() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 100));
    assert.equal(await visible(), false, await page.locator('[role="alert"]').allInnerTexts().then(messages => messages.join(' ')));
    assert.ok(await tray(), 'Tray icon must remain registered while the window is hidden');
    console.log('Native tray creation, hidden window and active WebView confirmed.');
  } finally { await browser.close(); }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
