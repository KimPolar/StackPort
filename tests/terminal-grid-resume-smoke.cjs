// Use two fresh app processes with the same isolated data directory and WebView2 profile.
const { chromium } = require(process.env.STACKPORT_PLAYWRIGHT_PATH || 'playwright');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const root = process.env.STACKPORT_TEST_ROOT;
const phase = process.env.STACKPORT_THEME_PHASE;
const role = (scope, kind, name) => scope.getByRole(kind, { name, exact: true });
const button = (scope, name) => role(scope, 'button', name);
const marker = 'SP_GRID_SYNTHETIC_OUTPUT';
const geometry = { mode: 'grid', slots: [3, 2, 1, 4], width: 55, height: 45 };
const tabs = [1, 2, 3, 4].map(number => ({ number, pinned: false, launch: { kind: 'local', shell: 'cmd' } }));

// Count only the disposable app's direct CMD children. No process arguments are read.
function shellCount() {
  const powershell = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const result = execFileSync(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', String.raw`
    $ErrorActionPreference = 'Stop'
    $app = Get-Process -Id ([int]$env:STACKPORT_TEST_WINDOW_PID)
    if ($app.Path -ne $env:STACKPORT_TEST_APP_EXE) { throw 'Invalid isolated StackPort process' }
    @(Get-CimInstance Win32_Process -Property ProcessId -Filter "ParentProcessId=$($app.Id) AND Name='cmd.exe'").Count
  `], { encoding: 'utf8', windowsHide: true, timeout: 15000 });
  assert.match(result.trim(), /^\d+$/);
  return Number(result.trim());
}

async function verify(page) {
  const grid = page.locator('.terminal-grid');
  const cell = slot => grid.locator('.terminal-cell[data-slot="' + slot + '"]:visible');
  const active = grid.locator('.terminal-cell[data-active="true"]:visible');
  const picker = role(page, 'combobox', '터미널 배치');
  const columns = role(grid, 'separator', '터미널 열 너비');
  const rows = role(grid, 'separator', '터미널 행 높이');
  const capture = state => grid.screenshot({ path: path.join(root, 'terminal-grid-' + state + '.png') });
  const invoke = name => page.evaluate(command => window.__TAURI_INTERNALS__.invoke(command), name);
  const line = (pane, pattern) => pane.locator('.xterm-rows > div').filter({ hasText: pattern }).last();
  async function send(pane, command) {
    await pane.locator('.xterm-helper-textarea').focus();
    await page.keyboard.insertText(command);
    await page.keyboard.press('Enter');
  }
  async function verifySaved(activeNumber) {
    const deadline = Date.now() + 7000;
    let state;
    do {
      state = (await invoke('get_workspace_resume')).state;
      const selection = state?.terminal_selection;
      if (selection?.active_number === activeNumber && selection.grid?.width === geometry.width &&
          selection.grid.height === geometry.height && selection.grid.slots.join() === geometry.slots.join()) break;
      await page.waitForTimeout(100);
    } while (Date.now() < deadline);
    assert.deepEqual(state?.layout, { kind: 'tool', tool: 'terminal' });
    assert.deepEqual(state.terminal_selection, { active_number: activeNumber, tabs, grid: geometry });
    assert.ok(!JSON.stringify(state).includes(marker), 'Terminal output entered workspace persistence.');
  }
  async function checkPanes(activeNumber) {
    await page.locator('.terminal-grid[data-layout="grid"]').waitFor();
    assert.equal(await picker.inputValue(), 'grid');
    assert.equal(await grid.locator('.terminal-cell:visible').count(), 4);
    assert.equal(await button(grid, '분할로 복귀').count(), 0);
    assert.equal(await columns.getAttribute('aria-valuenow'), String(geometry.width));
    assert.equal(await rows.getAttribute('aria-valuenow'), String(geometry.height));
    const first = await cell(0).boundingBox();
    const last = await cell(3).boundingBox();
    assert.ok(Math.abs(first.width / (first.width + last.width) - 0.55) < 0.01);
    assert.ok(Math.abs(first.height / (first.height + last.height) - 0.45) < 0.01);
    for (const [slot, number] of geometry.slots.entries()) {
      await role(cell(slot), 'tabpanel', 'CMD ' + number).waitFor();
    }
    assert.equal(await active.getAttribute('data-slot'), String(geometry.slots.indexOf(activeNumber)));
    await page.getByRole('tab', { name: 'CMD ' + activeNumber, exact: true, selected: true }).waitFor();
  }

  await page.setViewportSize({ width: 1440, height: 920 });
  await button(page, '명령 팔레트').waitFor();
  if (phase === 'write') {
    assert.equal(shellCount(), 0);
    await button(page, '터미널').click();
    for (const { number } of tabs) {
      await button(page, 'CMD 열기').click();
      await page.getByRole('tab', { name: 'CMD ' + number, exact: true, selected: true }).waitFor();
      await line(active, />\s*$/).waitFor();
      await send(active, 'set "SP_GRID_REPLAY=' + marker + '"');
      await send(active, 'echo %SP_GRID_REPLAY%');
      await line(active, new RegExp('^' + marker + '\\s*$')).waitFor();
    }
    assert.equal(shellCount(), 4);
    await picker.selectOption('grid');
    await role(grid, 'combobox', '1번 영역 터미널').selectOption({ label: 'CMD 3' });
    await columns.press('ArrowRight');
    await rows.press('ArrowUp');
    await button(cell(1), '이 터미널 확대').click();
    await button(grid, '분할로 복귀').waitFor();
    assert.equal(await grid.locator('.terminal-cell:visible').count(), 1);
    await verifySaved(2);
    await capture('zoomed');
    return;
  }

  // Startup must restore the grid, not the transient zoom or any running shell.
  await checkPanes(2);
  await verifySaved(2);
  assert.equal(await button(grid, 'CMD 다시 열기').count(), 4);
  assert.equal(await grid.locator('.xterm').count(), 0);
  assert.equal(shellCount(), 0);
  await capture('resumed');
  for (const [index, slot] of [0, 2].entries()) {
    const number = geometry.slots[slot];
    await button(cell(slot), 'CMD 다시 열기').click();
    await line(cell(slot), />\s*$/).waitFor();
    await checkPanes(number);
    assert.equal(await grid.locator('.xterm').count(), index + 1);
    assert.equal(await button(grid, 'CMD 다시 열기').count(), 3 - index);
    assert.equal(shellCount(), index + 1);
    await send(cell(slot), 'if defined SP_GRID_REPLAY (echo REPLAYED) else (echo FRESH)');
    await line(cell(slot), /^FRESH\s*$/).waitFor();
    assert.ok(!(await grid.innerText()).includes(marker));
    await verifySaved(number);
  }
  await capture('reopened');
}

async function main() {
  assert.equal(process.platform, 'win32');
  assert.ok(['write', 'read'].includes(phase));
  assert.ok(root && /^[a-z]:[\\/]/i.test(root) && path.resolve(root) !== path.parse(root).root);
  assert.equal(process.env.STACKPORT_TEST_APP_EXE, path.join(root, 'stackport.exe'));
  assert.ok(/^[1-9]\d*$/.test(process.env.STACKPORT_TEST_WINDOW_PID));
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
      await page.screenshot({ path: path.join(root, 'terminal-grid-' + phase + '-failure.png') }).catch(() => {});
      throw error;
    }
    assert.deepEqual(errors, []);
    console.log('Terminal grid persistence ' + phase + ' passed.');
  } finally { await browser.close(); }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
