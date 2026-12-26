// Run against a fresh, isolated Windows StackPort app and WebView2 profile only.
// Send keys to this WebView only. Do not register a desktop hotkey or hide the test window.
const { chromium } = require(process.env.STACKPORT_PLAYWRIGHT_PATH || 'playwright');
const assert = require('node:assert/strict');
const path = require('node:path');

const root = process.env.STACKPORT_TEST_ROOT;
const desktop = { width: 1190, height: 790 };
const role = (scope, kind, name) => scope.getByRole(kind, { name, exact: true });
const button = (scope, name) => role(scope, 'button', name);
const invoke = (page, name, args = {}) => page.evaluate(([key, params]) => window.__TAURI_INTERNALS__.invoke(key, params), [name, args]);
const native = (page, name) => invoke(page, 'plugin:window|' + name, { label: 'main' });

// Poll the actual native result, including debounced workspace saves.
async function until(read, match, detail) {
  const deadline = Date.now() + 12000;
  do {
    const value = await read();
    if (match(value)) return value;
    await new Promise(resolve => setTimeout(resolve, 100));
  } while (Date.now() < deadline);
  assert.fail(detail);
}

async function verifyPopup(page) {
  await page.emulateMedia({ colorScheme: 'light' });
  await page.setViewportSize(desktop);
  const tools = role(page, 'navigation', '작업 도구');
  const quick = role(page, 'region', '빠른 터미널');
  const pin = button(quick, '항상 위');
  const globalKey = button(quick, '전역 단축키');
  const tray = button(quick, '트레이로 숨기기');
  const back = button(quick, '작업 공간으로 돌아가기');
  const toggle = () => page.keyboard.press('Control+Backquote');
  const tabs = page.locator('.terminal-tabs [role="tab"]');
  const selected = name => page.getByRole('tab', { name, exact: true, selected: true });
  const active = page.locator('.terminal-panel:visible');
  const rows = active.locator('.xterm-rows > div');
  const input = active.locator('.xterm-helper-textarea');
  const panes = () => page.locator('#workspace-panes > .workspace-pane-slot:visible > div')
    .evaluateAll(nodes => nodes.map(node => node.id.replace('workspace-pane-', '')));
  const saved = () => invoke(page, 'get_workspace_resume');
  const topmost = expected => until(() => native(page, 'is_always_on_top'), value => value === expected,
    'Native always-on-top should be ' + expected);
  // Exercise the same frontend event contract as tray actions, while the window stays visible.
  const request = payload => invoke(page, 'plugin:event|emit_to', {
    target: { kind: 'AnyLabel', label: 'main' }, event: 'quick-terminal-request', payload,
  });
  async function expectQuick(pinned) {
    await quick.waitFor();
    await tools.waitFor({ state: 'hidden' });
    await until(() => pin.getAttribute('aria-pressed'), value => value === String(pinned), 'Pin button state');
    await topmost(pinned);
    assert.equal(await globalKey.getAttribute('aria-pressed'), 'false');
    assert.ok(await tray.isEnabled());
    assert.deepEqual(await panes(), ['terminal']);
  }
  async function expectWorkspace(expected) {
    await quick.waitFor({ state: 'hidden' });
    await tools.waitFor();
    await topmost(false);
    assert.deepEqual(await panes(), expected);
  }
  async function capture(suffix, size) {
    await page.setViewportSize(size);
    await page.screenshot({ path: path.join(root, 'quick-terminal-' + suffix + '.png') });
    assert.ok(await active.evaluate(element => {
      const viewport = element.querySelector('.xterm-viewport');
      return getComputedStyle(viewport).backgroundColor === getComputedStyle(element.closest('.terminal-card')).backgroundColor;
    }), 'The space below the last complete row must use the selected terminal background');
    for (const control of [quick, pin, globalKey, tray, back]) {
      assert.ok(await control.evaluate(element => {
        const box = element.getBoundingClientRect();
        return box.width > 0 && box.height > 0 && box.left >= 0 && box.right <= innerWidth + 1 &&
          box.top >= 0 && box.bottom <= innerHeight + 1 && element.scrollWidth <= element.clientWidth + 1;
      }), suffix + ' popup actions must fit the viewport');
    }
  }
  async function send(command) {
    await page.keyboard.insertText(command);
    await page.keyboard.press('Enter');
  }
  async function close(name) {
    page.once('dialog', prompt => prompt.accept());
    await button(page, name + ' 터미널 닫기').click();
    await role(page, 'tab', name).waitFor({ state: 'detached' });
  }

  await expectWorkspace(['workspace']);
  const initialSize = await native(page, 'outer_size');
  const initialPosition = await native(page, 'outer_position');
  const settings = role(page, 'dialog', '화면 설정');
  await button(page, '화면 설정').click();
  await settings.waitFor();
  await toggle();
  assert.ok(await settings.isVisible());
  await page.keyboard.press('Escape');
  await settings.waitFor({ state: 'hidden' });
  await expectWorkspace(['workspace']);

  await toggle();
  await expectQuick(false);
  await page.getByText('열린 터미널이 없습니다', { exact: true }).waitFor();
  assert.equal(await tabs.count(), 0);
  const local = role(page, 'dialog', '로컬 터미널');
  await button(page, '로컬 터미널 열기').click();
  await local.waitFor();
  await toggle();
  assert.ok(await local.isVisible());
  await button(local, '닫기').click();
  await local.waitFor({ state: 'hidden' });
  await expectQuick(false);
  await button(page, 'CMD 열기').click();
  const first = selected('CMD 1');
  await first.waitFor();
  const id = await first.getAttribute('id');
  await rows.filter({ hasText: />\s*$/ }).first().waitFor();
  const marker = 'SP_QUICK_' + Date.now();
  await input.focus();
  await send('set "SP_POPUP_PROBE=' + marker + '"');
  await send('echo BEFORE_%SP_POPUP_PROBE%');
  await rows.filter({ hasText: new RegExp('^BEFORE_' + marker + '\\s*$') }).first().waitFor();
  await pin.click();
  await expectQuick(true);
  await capture('desktop', desktop);
  await capture('narrow', { width: 530, height: 550 });
  await page.emulateMedia({ colorScheme: 'dark' });
  await capture('dark', { width: 935, height: 665 });
  await page.emulateMedia({ colorScheme: 'light' });
  await page.setViewportSize(desktop);
  const firstSave = await until(saved, data => data.state?.terminal_selection?.active_number === 1, 'Initial CMD was not saved');
  assert.deepEqual(firstSave.state.layout, { kind: 'tool', tool: 'workspace' });
  assert.ok(!JSON.stringify(firstSave).includes(marker));

  await input.focus();
  await toggle();
  await expectWorkspace(['workspace']);
  await until(() => native(page, 'outer_size'), size =>
    Math.abs(size.width - initialSize.width) <= 2 && Math.abs(size.height - initialSize.height) <= 2, 'Window size not restored');
  await until(() => native(page, 'outer_position'), pos =>
    Math.abs(pos.x - initialPosition.x) <= 2 && Math.abs(pos.y - initialPosition.y) <= 2, 'Window position not restored');

  await button(page, '화면 분할').click();
  const separator = role(page, 'separator', '데이터베이스 창 크기');
  await separator.press('ArrowRight');
  assert.equal(await separator.getAttribute('aria-valuenow'), '55');
  const split = await until(saved, data => data.state?.layout?.size === 55, 'Resized split was not saved');
  await button(page, '빠른 터미널').click();
  await expectQuick(true);
  assert.equal(await first.getAttribute('id'), id);
  assert.equal(await tabs.count(), 1);
  await until(() => input.evaluate(el => document.activeElement === el), Boolean, 'The active shell should receive focus');
  await send('echo AFTER_%SP_POPUP_PROBE%');
  await rows.filter({ hasText: new RegExp('^AFTER_' + marker + '\\s*$') }).first().waitFor();
  await pin.click();
  await expectQuick(false);
  // Force another save inside the temporary popup without changing the underlying split.
  await button(page, 'CMD 열기').click();
  await selected('CMD 2').waitFor();
  const secondSave = await until(saved, data => data.state?.terminal_selection?.active_number === 2, 'Second CMD was not saved');
  assert.deepEqual(secondSave.state.layout, split.state.layout);
  assert.equal(secondSave.state.explorer_open, split.state.explorer_open);
  await close('CMD 2');
  await back.click();
  await expectWorkspace(['workspace', 'terminal']);
  assert.equal(await separator.getAttribute('aria-valuenow'), '55');

  await page.keyboard.press('Control+Shift+P');
  const search = role(page, 'combobox', '명령 검색');
  await search.fill('빠른 터미널');
  await page.getByRole('option', { name: /빠른 터미널/ }).first().waitFor();
  await search.press('Enter');
  await expectQuick(false);
  await request('workspace');
  await expectWorkspace(['workspace', 'terminal']);
  await request('open');
  await expectQuick(false);
  assert.equal(await first.getAttribute('id'), id);
  await close('CMD 1');
  await back.click();
  await expectWorkspace(['workspace', 'terminal']);
  assert.equal(await separator.getAttribute('aria-valuenow'), '55');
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
    try { await verifyPopup(page); }
    catch (error) {
      await page.screenshot({ path: path.join(root, 'quick-terminal-failure.png') }).catch(() => {});
      throw error;
    }
    assert.deepEqual(errors, []);
    console.log('Quick terminal shortcut, pin, native window restore, CMD continuity, narrow controls, split persistence and tray events passed.');
  } finally { await browser.close(); }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
