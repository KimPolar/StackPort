// Run only against a disposable Windows workspace and WebView2 profile.
const { chromium } = require(process.env.STACKPORT_PLAYWRIGHT_PATH || 'playwright');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = process.env.STACKPORT_TEST_ROOT;
const role = (scope, kind, name) => scope.getByRole(kind, { name, exact: true });
const button = (scope, name) => role(scope, 'button', name);

async function verifyGrid(page) {
  const desktop = { width: 1440, height: 920 };
  const grid = page.locator('.terminal-grid');
  const visible = grid.locator('.terminal-cell:visible');
  const active = grid.locator('.terminal-cell[data-active="true"]:visible');
  const cell = slot => grid.locator('.terminal-cell[data-slot="' + slot + '"]:visible');
  const tab = n => role(page, 'tab', 'CMD ' + n);
  const row = (scope, pattern) => scope.locator('.xterm-rows > div').filter({ hasText: pattern }).last();
  const layout = role(page, 'combobox', '터미널 배치');
  const columns = role(grid, 'separator', '터미널 열 너비');
  const rows = role(grid, 'separator', '터미널 행 높이');
  const capture = name => page.screenshot({ path: path.join(root, 'terminal-grid-' + name + '.png') });
  const shellInputs = new Map();

  // Check actual cells in visual order. Tab order can differ after a swap.
  async function check(mode, expected) {
    await page.locator('.terminal-grid[data-layout="' + mode + '"]').waitFor();
    const count = Array.isArray(expected) ? expected.length : expected;
    assert.equal(await visible.count(), count);
    assert.equal(await active.count(), 1);
    const ids = await visible.evaluateAll(cells => cells
      .sort((a, b) => Number(a.dataset.slot) - Number(b.dataset.slot))
      .map(cell => cell.querySelector('.terminal-panel').getAttribute('aria-labelledby')));
    const selected = page.getByRole('tab', { selected: true, name: /^CMD \d+$/ });
    assert.equal(await active.locator('.terminal-panel').getAttribute('aria-labelledby'), await selected.getAttribute('id'));
    assert.equal(new Set(ids).size, count);
    if (Array.isArray(expected)) assert.deepEqual(ids, await Promise.all(expected.map(n => tab(n).getAttribute('id'))));
    await page.waitForFunction(count => {
      const panes = [...document.querySelectorAll('.terminal-cell')].filter(el => el.getClientRects().length);
      return panes.length === count && panes.every(el => {
        const screen = el.querySelector('.xterm-screen')?.getBoundingClientRect();
        const area = el.getBoundingClientRect();
        const panel = el.querySelector('.terminal-panel');
        return screen && screen.width > 0 && screen.height > 0 &&
          panel.scrollHeight <= panel.clientHeight + 1 && panel.scrollWidth <= panel.clientWidth + 1 &&
          screen.width <= area.width + 1 && screen.height <= area.height + 1;
      });
    }, count);
    assert.equal(await grid.locator('.terminal-error:visible').count(), 0);
    for (const [n, handle] of shellInputs) {
      assert.ok(await handle.evaluate(el => el.isConnected), 'Recreated the emulator for CMD ' + n);
    }
  }

  async function focus(slot, n) {
    await cell(slot).locator('.xterm-screen').click();
    await page.getByRole('tab', { name: 'CMD ' + n, exact: true, selected: true }).waitFor();
    await cell(slot).locator('.xterm-helper-textarea:focus').waitFor({ state: 'attached' });
    assert.equal(await active.getAttribute('data-slot'), String(slot));
  }

  async function type(command) {
    await page.keyboard.insertText(command);
    await page.keyboard.press('Enter');
  }

  // Each CMD owns an environment variable. Its expanded value is absent from
  // the submitted command and proves that the shell survived layout changes.
  async function verifyShell(slot, n, stage) {
    await focus(slot, n);
    await type('echo SP-%SP_GRID%-' + stage);
    await row(cell(slot), new RegExp('^SP-' + n + '-' + stage + '\\s*$')).waitFor();
    const otherRows = await grid.locator('.terminal-cell:not([data-active="true"]) .xterm-rows').allTextContents();
    assert.ok(otherRows.every(text => !text.includes('-' + stage)), 'Input escaped its selected terminal.');
  }

  async function close(n) {
    page.once('dialog', prompt => prompt.accept());
    await button(page, 'CMD ' + n + ' 터미널 닫기').click();
    await tab(n).waitFor({ state: 'detached' });
    await shellInputs.get(n).dispose();
    shellInputs.delete(n);
  }

  async function resize(handle, dimension, arrow) {
    const first = cell(0).locator('.xterm-screen');
    const original = (await first.boundingBox())[dimension];
    const changed = (comparison, size) => page.waitForFunction(({ dimension, comparison, size }) => {
      const rect = document.querySelector('.terminal-cell[data-slot="0"]:not([hidden]) .xterm-screen').getBoundingClientRect();
      if (comparison === 'larger') return rect[dimension] > size + 1;
      if (comparison === 'smaller') return rect[dimension] < size - 1;
      return Math.abs(rect[dimension] - size) < 2;
    }, { dimension, comparison, size });
    await handle.press(arrow);
    await changed('larger', original);
    await handle.press('Home');
    await changed('smaller', original);
    await handle.press('End');
    await changed('larger', original);
    await handle.dblclick();
    await changed('equal', original);
    const rect = await handle.boundingBox();
    const x = rect.x + rect.width / 2;
    const y = rect.y + rect.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x - (dimension === 'width' ? 70 : 0), y - (dimension === 'height' ? 65 : 0), { steps: 5 });
    await page.mouse.up();
    await changed('smaller', original);
    await handle.dblclick();
    await changed('equal', original);
  }

  await page.emulateMedia({ colorScheme: 'light' });
  await page.setViewportSize(desktop);
  await button(page, '터미널').click();
  for (let n = 1; n <= 5; n++) {
    await button(page, 'CMD 열기').click();
    await page.getByRole('tab', { name: 'CMD ' + n, exact: true, selected: true }).waitFor();
    await row(active, />\s*$/).waitFor();
    const input = active.locator('.xterm-helper-textarea');
    shellInputs.set(n, await input.elementHandle());
    await input.focus();
    await type('set "SP_GRID=' + n + '"');
    await type('echo SP-%SP_GRID%-READY');
    await row(active, new RegExp('^SP-' + n + '-READY\\s*$')).waitFor();
  }
  await check('single', [5]);
  await tab(1).click();
  await layout.selectOption('side');
  await check('side', [1, 2]);
  await verifyShell(1, 2, 'SIDE');
  await capture('side');
  await resize(columns, 'width', 'ArrowRight');
  await layout.selectOption('stack');
  await check('stack', [1, 2]);
  await resize(rows, 'height', 'ArrowDown');
  await verifyShell(0, 1, 'STACK');

  await layout.selectOption('grid');
  await check('grid', [1, 2, 3, 4]);
  await verifyShell(2, 3, 'GRID');
  await page.keyboard.press('Control+Shift+F');
  const search = cell(2).getByLabel('터미널 출력 검색어');
  await search.waitFor();
  assert.equal(await grid.getByRole('search').count(), 1);
  await search.fill('SP-3-GRID');
  await search.press('Enter');
  await cell(2).locator('.xterm-find-result-decoration').first().waitFor();
  await search.press('Escape');
  await search.waitFor({ state: 'detached' });
  await button(cell(1), '출력 저장').click();
  const dialog = role(page, 'dialog', '터미널 출력 저장');
  await dialog.getByText('CMD 2', { exact: true }).waitFor();
  await button(dialog, '취소').click();
  await dialog.waitFor({ state: 'detached' });
  await check('grid', [1, 2, 3, 4]);
  await capture('four');

  const broadcast = role(page, 'dialog', '터미널 동시 입력');
  const launch = button(page, '터미널 동시 입력');
  await launch.click();
  const target = n => role(broadcast, 'checkbox', 'CMD ' + n);
  assert.equal(await broadcast.locator('input:checked').count(), 0);
  await target(5).check();
  await button(broadcast, '분할 영역 4개 선택').click();
  for (let n = 1; n <= 5; n++) assert.equal(await target(n).isChecked(), n <= 4);
  await role(broadcast, 'textbox', '동시 입력 내용').fill('echo SP-VISIBLE-%SP_GRID%');
  const enter = role(broadcast, 'checkbox', 'Enter 함께 보내기');
  assert.equal(await enter.isChecked(), false);
  await enter.check();
  await button(broadcast, '전송 검토').click();
  await broadcast.getByLabel('전송할 내용', { exact: true }).waitFor();
  assert.equal(await broadcast.getByRole('listitem').count(), 4);
  assert.doesNotMatch(await broadcast.innerText(), /CMD 5/);
  await button(broadcast, '전송').click();
  await button(broadcast, '새 입력').waitFor();
  assert.equal(await broadcast.getByText('전송됨', { exact: true }).count(), 4, await broadcast.innerText());
  await button(broadcast, '닫기').click();
  for (let n = 1; n <= 4; n++) await row(cell(n - 1), new RegExp('^SP-VISIBLE-' + n + '\\s*$')).waitFor();

  await role(grid, 'combobox', '1번 영역 터미널').selectOption({ label: 'CMD 3' });
  await check('grid', [3, 2, 1, 4]);
  await verifyShell(0, 3, 'SWAP');
  await tab(4).click();
  await check('grid', [3, 2, 1, 4]);
  await tab(5).click();
  await check('grid', [3, 2, 1, 5]);
  assert.doesNotMatch(await cell(3).innerText(), /SP-VISIBLE/);
  await verifyShell(3, 5, 'REPLACE');
  await button(cell(1), '이 터미널 확대').click();
  await button(page, '분할로 복귀').waitFor();
  assert.equal(await visible.count(), 1);
  assert.equal(await active.locator('.terminal-panel').getAttribute('aria-labelledby'), await tab(2).getAttribute('id'));
  await launch.click();
  await broadcast.waitFor();
  assert.equal(await broadcast.getByText(/분할 영역/).count(), 0);
  await button(broadcast, '닫기').click();
  await button(page, '분할로 복귀').click();
  await check('grid', [3, 2, 1, 5]);
  await verifyShell(1, 2, 'RESTORED');

  await button(page, '탐색기 접기').click();
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.setViewportSize({ width: 660, height: 620 });
  await page.waitForFunction(() => document.documentElement.dataset.colorScheme === 'dark');
  await check('grid', [3, 2, 1, 5]);
  await verifyShell(3, 5, 'NARROW');
  await page.waitForFunction(() => {
    const tab = document.querySelector('.terminal-tab.selected');
    const rect = tab.getBoundingClientRect();
    const strip = tab.parentElement.getBoundingClientRect();
    return rect.left >= strip.left - 1 && rect.right <= strip.right + 1;
  });
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await capture('compact');
  await page.setViewportSize(desktop);
  await close(4); // Already hidden. The visible arrangement must be untouched.
  await check('grid', [3, 2, 1, 5]);
  await close(5);
  await check('grid', 3);
  assert.ok((await cell(2).boundingBox()).width > (await cell(0).boundingBox()).width * 1.5);
  await close(3);
  await check('side', 2);
  await close(2);
  await check('single', [1]);
  await verifyShell(0, 1, 'FINAL');
  await close(1);
  await grid.waitFor({ state: 'detached' });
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
    try { await verifyGrid(page); }
    catch (error) {
      await page.screenshot({ path: path.join(root, 'terminal-grid-failure.png') }).catch(() => {});
      throw error;
    }
    assert.deepEqual(errors, []);
    console.log('Independent CMD terminals, split resizing, search, swaps, zoom, narrow layout and tab closure passed.');
  } finally { await browser.close(); }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
