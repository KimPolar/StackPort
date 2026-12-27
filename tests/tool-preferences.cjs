/* Run against an isolated StackPort window with a fresh WebView2 profile. */
const assert = require('node:assert/strict');
const path = require('node:path');
const { chromium } = require(process.env.STACKPORT_PLAYWRIGHT_PATH || 'playwright');

const root = process.env.STACKPORT_TEST_ROOT;
const role = (scope, kind, name) => scope.getByRole(kind, { name, exact: true });
const button = (scope, name) => role(scope, 'button', name);
const tools = ['데이터베이스', '터미널', '파일 탐색', '원격 화면', '네트워크', '모델'];
const customized = ['데이터베이스', '파일 탐색', '터미널', '네트워크'];

async function verify(page) {
  const nav = role(page, 'navigation', '작업 도구');
  const more = button(nav, '도구 더보기');
  const menu = page.getByRole('menu').filter({ has: role(page, 'menuitem', '작업 도구 설정') });
  const dialog = role(page, 'dialog', '화면 설정');
  const tab = role(dialog, 'tab', '작업 도구');
  const startup = role(dialog, 'combobox', '시작 도구');
  const reset = button(dialog, '작업 도구 기본값 복원');
  const shown = name => role(dialog, 'checkbox', name + ' 표시');
  const split = button(page, '화면 분할');
  const second = role(page, 'combobox', '두 번째 도구');
  const screenshot = (scope, name) => scope.screenshot({ path: path.join(root, name + '.png') });

  async function toolbar(expected) {
    await nav.waitFor();
    const buttons = nav.getByRole('button', { name: new RegExp('^(' + tools.join('|') + ')$') });
    const names = await buttons.evaluateAll(nodes => nodes.map(node => node.querySelector('span')?.textContent));
    assert.deepEqual(names, expected);
  }
  async function closeSettings() {
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'detached' });
  }
  async function settingsFromMenu() {
    await more.click();
    await role(menu, 'menuitem', '작업 도구 설정').click();
    await startup.waitFor();
    assert.equal(await tab.getAttribute('aria-selected'), 'true');
  }
  async function saved(first) {
    let layout;
    for (let attempt = 0; attempt < 80; attempt++) {
      const { state } = await page.evaluate(() => window.__TAURI_INTERNALS__.invoke('get_workspace_resume'));
      layout = state?.layout;
      if (layout?.first?.tool === first && layout.second?.tool === 'files' &&
          layout.direction === 'stack' && layout.size === 55) return;
      await new Promise(resolve => setTimeout(resolve, 75));
    }
    assert.fail('Split layout did not persist: ' + JSON.stringify(layout));
  }
  async function expectSplit(first, name) {
    await page.locator('#workspace-pane-' + first).waitFor();
    await page.locator('#workspace-pane-files').waitFor();
    assert.equal(await button(nav, name).getAttribute('aria-current'), 'page');
    assert.equal(await second.inputValue(), 'files');
    assert.equal(await role(page, 'combobox', '분할 방향').inputValue(), 'stack');
    assert.equal(await role(page, 'separator', name + ' 창 크기').getAttribute('aria-valuenow'), '55');
  }

  await page.setViewportSize({ width: 1280, height: 820 });
  await page.emulateMedia({ colorScheme: 'light' });
  await toolbar(tools);
  await button(page, '화면 설정').click();
  await tab.click();
  assert.equal(await startup.inputValue(), 'restore');
  const values = await startup.locator('option').evaluateAll(options => options.map(o => o.value));
  assert.deepEqual(values.sort(), ['files', 'models', 'network', 'rdp', 'restore', 'terminal', 'workspace']);
  for (const name of tools.slice(1)) await shown(name).uncheck();
  assert.equal(await shown('데이터베이스').isChecked(), true);
  assert.equal(await shown('데이터베이스').isDisabled(), true);
  await shown('터미널').check();
  assert.equal(await shown('데이터베이스').isEnabled(), true);
  await reset.click();
  for (const name of tools) assert.equal(await shown(name).isChecked(), true);
  assert.equal(await button(dialog, '데이터베이스 위로 이동').isDisabled(), true);
  assert.equal(await button(dialog, '모델 아래로 이동').isDisabled(), true);
  const up = button(dialog, '파일 탐색 위로 이동');
  await up.press('Enter');
  await up.and(page.locator(':focus')).waitFor();
  await button(dialog, '파일 탐색 아래로 이동').click();
  await up.click();
  await shown('원격 화면').uncheck();
  await shown('모델').uncheck();
  await startup.selectOption('network');
  await screenshot(dialog, 'tool-preferences');
  await page.setViewportSize({ width: 390, height: 620 });
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.locator('html[data-color-scheme="dark"]').waitFor();
  await screenshot(dialog, 'tool-preferences-narrow');
  assert.ok(await dialog.evaluate(d => [d, d.querySelector('[role=tabpanel]:not([hidden])')]
    .every(el => el && el.scrollWidth <= el.clientWidth + 1)), 'Tool controls overflow the narrow dialog.');
  await closeSettings();
  await page.setViewportSize({ width: 1280, height: 820 });
  await page.emulateMedia({ colorScheme: 'light' });
  await toolbar(customized);
  assert.equal(await button(nav, '데이터베이스').getAttribute('aria-current'), 'page');
  await more.press('Enter');
  await menu.waitFor();
  await role(menu, 'menuitem', '원격 화면').waitFor();
  await role(menu, 'menuitem', '모델').waitFor();
  await screenshot(page, 'tool-preferences-menu');
  await page.keyboard.press('Escape');
  await menu.waitFor({ state: 'hidden' });
  await more.and(page.locator(':focus')).waitFor();
  await more.click();
  await role(menu, 'menuitem', '원격 화면').press('Enter');
  await page.locator('#workspace-pane-rdp').waitFor();
  await menu.waitFor({ state: 'hidden' });
  await button(nav, '데이터베이스').click();
  await toolbar(customized);

  // Startup changes should preserve the secondary pane and the divider.
  await split.click();
  await second.selectOption('files');
  await role(page, 'combobox', '분할 방향').selectOption('stack');
  await role(page, 'separator', '데이터베이스 창 크기').press('ArrowDown');
  await saved('workspace');
  await page.reload();
  await expectSplit('network', '네트워크');
  await toolbar(customized);
  await settingsFromMenu();
  assert.equal(await startup.inputValue(), 'network');
  assert.equal(await shown('원격 화면').isChecked(), false);
  assert.equal(await shown('모델').isChecked(), false);
  await reset.click();
  assert.equal(await startup.inputValue(), 'restore');
  await closeSettings();
  await toolbar(tools);
  await expectSplit('network', '네트워크');
  await button(nav, '데이터베이스').click();
  await saved('workspace');
  await page.reload();
  await expectSplit('workspace', '데이터베이스');
  await toolbar(tools);
}

async function main() {
  assert.ok(root && path.isAbsolute(root) && process.env.STACKPORT_CDP_URL, 'Use an isolated StackPort test root and CDP URL.');
  const browser = await chromium.connectOverCDP(process.env.STACKPORT_CDP_URL);
  const page = browser.contexts().flatMap(context => context.pages())[0];
  const errors = [];
  page.on('pageerror', error => errors.push(String(error)));
  try {
    await verify(page);
    assert.deepEqual(errors, []);
    console.log('Workspace tool order, visibility, menu focus, startup override and split restoration passed.');
  } catch (error) {
    await page.screenshot({ path: path.join(root, 'tool-preferences-failure.png') }).catch(() => {});
    throw error;
  } finally {
    await browser.close();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
