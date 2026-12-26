// Run against a fresh Windows app profile. Never use a personal workspace.
const { chromium } = require(process.env.STACKPORT_PLAYWRIGHT_PATH || 'playwright');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = process.env.STACKPORT_TEST_ROOT;
const role = (scope, kind, name) => scope.getByRole(kind, { name, exact: true });
const button = (scope, name) => role(scope, 'button', name);

async function verifyShortcuts(page) {
  const desktop = { width: 1440, height: 920 };
  const dialog = role(page, 'dialog', '키보드 단축키');
  const search = role(dialog, 'searchbox', '단축키 검색');
  const palette = role(page, 'dialog', '명령 팔레트');
  const trigger = button(page, '명령 팔레트');
  const change = title => button(dialog, title + ' 단축키 변경');
  const keys = chord => page.keyboard.press(chord);
  const capture = name => dialog.screenshot({ path: path.join(root, 'keyboard-shortcuts-' + name + '.png') });

  async function checkSize() {
    await page.waitForFunction(() => document.fonts.status === 'loaded');
    assert.ok(await dialog.evaluate(el => {
      const box = el.getBoundingClientRect();
      return box.top >= -1 && box.bottom <= innerHeight + 1 && box.left >= -1 && box.right <= innerWidth + 1
        && el.scrollWidth <= el.clientWidth + 1
        && [...el.querySelectorAll('*')].every(item => {
          const style = getComputedStyle(item);
          return !['scroll', 'auto'].includes(style.overflowX) || item.scrollWidth <= item.clientWidth + 1;
        });
    }), 'Keyboard settings extend outside the viewport or require horizontal scrolling.');
  }

  async function edit(title, chord) {
    await change(title).click();
    await keys(chord);
  }
  async function close(action) {
    await button(dialog, action).click();
    await dialog.waitFor({ state: 'hidden' });
  }
  async function bindings(key) {
    await trigger.waitFor();
    const declared = (await trigger.getAttribute('aria-keyshortcuts') || '').split(/\s+/);
    assert.ok(declared.includes('Control+Shift+' + key), 'Toolbar shortcut mismatch: ' + declared.join(' '));
    assert.equal(declared.includes('Control+Shift+' + (key === 'P' ? 'K' : 'P')), false);
    assert.match(await trigger.getAttribute('title'), new RegExp('Ctrl\\+Shift\\+' + key));
  }

  await page.emulateMedia({ colorScheme: 'light' });
  await page.setViewportSize(desktop);
  await bindings('P');
  await keys('F1');
  await search.waitFor();
  await checkSize();
  await capture('default');
  await search.fill('Ctrl+Enter');
  await change('명령 팔레트').waitFor({ state: 'hidden' });
  assert.match(await dialog.innerText(), /SQL/);
  assert.match(await dialog.innerText(), /실행/);
  await capture('search');
  await search.fill('');
  await change('명령 팔레트').waitFor();
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.setViewportSize({ width: 530, height: 560 });
  await page.waitForFunction(() => document.documentElement.dataset.colorScheme === 'dark');
  await checkSize();
  await capture('narrow-dark');
  await page.setViewportSize({ width: 410, height: 450 });
  await page.emulateMedia({ forcedColors: 'active' });
  await checkSize();
  await search.focus();
  await keys('Tab');
  assert.ok(await role(dialog, 'combobox', '단축키 범위').evaluate(node => node === document.activeElement));
  await keys('Tab');
  assert.ok(await change('명령 팔레트').evaluate(node => node === document.activeElement));
  await keys('Enter');
  assert.equal(await change('명령 팔레트').getAttribute('aria-pressed'), 'true');
  await capture('contrast');
  await keys('Escape');
  await page.emulateMedia({ forcedColors: 'none' });
  await page.setViewportSize(desktop);
  await page.emulateMedia({ colorScheme: 'light' });
  await edit('명령 팔레트', 'Escape');
  await change('명령 팔레트').waitFor();
  await edit('명령 팔레트', 'Control+Shift+Q');
  await dialog.getByRole('alert').filter({ hasText: '빠른 연결' }).waitFor();
  assert.equal(await page.locator('dialog[open]').count(), 1);
  await capture('conflict');
  await close('취소');
  await bindings('P');

  // Settings stay accessible even if the user unassigns the help shortcut.
  await button(page, '화면 설정').click();
  const appearance = role(page, 'dialog', '화면 설정');
  await button(appearance, '단축키 설정').click();
  await button(dialog, '키보드 단축키 해제').click();
  await close('저장');
  await keys('Escape');
  await appearance.waitFor({ state: 'hidden' });
  await keys('F1');
  assert.equal(await dialog.count(), 0);

  await keys('Control+Shift+P');
  await role(palette, 'combobox', '명령 검색').fill('키보드 단축키');
  await palette.getByRole('option', { name: /키보드 단축키/ }).click();
  await search.waitFor();
  await button(dialog, '키보드 단축키 기본값 복원').click();
  await close('저장');
  await keys('F1');
  await edit('명령 팔레트', 'Control+Shift+V');
  await dialog.getByRole('alert').filter({ hasText: '붙여넣기' }).waitFor();
  await keys('Escape');
  await edit('명령 팔레트', 'Control+Shift+K');
  await close('취소');
  await bindings('P');

  await keys('F1');
  await edit('명령 팔레트', 'Control+Shift+K');
  await edit('터미널', 'Control+Shift+Y');
  await edit('빠른 터미널', 'Control+Shift+J');
  await role(dialog, 'combobox', '단축키 범위').selectOption('changed');
  assert.equal(await dialog.getByRole('button', { name: /단축키 변경$/ }).count(), 3);
  await close('저장');
  await bindings('K');
  await keys('Control+Shift+P');
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  assert.equal(await palette.count(), 0, 'Previous shortcut still opened the palette.');
  await keys('Control+Shift+K');
  await palette.waitFor();
  await keys('Escape');
  await palette.waitFor({ state: 'hidden' });

  // Reload before launching any shells. Check both persisted bindings, not
  // merely the localStorage representation or a hot in-memory state.
  await page.reload();
  await bindings('K');
  await keys('Control+Shift+K');
  await palette.waitFor();
  await keys('Escape');
  await palette.waitFor({ state: 'hidden' });
  await button(page, '데이터베이스').click();
  const quick = role(page, 'region', '빠른 터미널');
  await keys('Control+Backquote');
  assert.equal(await quick.count(), 0);
  await keys('Control+Shift+J');
  await quick.waitFor();
  assert.match(await quick.innerText(), /Ctrl\s*\+\s*Shift\s*\+\s*J/);
  await keys('Control+Shift+J');
  await quick.waitFor({ state: 'hidden' });
  await keys('Control+Shift+Y');
  const cmd = button(page, 'CMD 열기');
  const active = page.locator('.terminal-cell[data-active="true"]:visible');
  const selected = n => page.getByRole('tab', { selected: true, name: 'CMD ' + n, exact: true });
  const prompt = active.locator('.xterm-rows > div').filter({ hasText: />\s*$/ }).last();
  async function type(value) {
    // The modifier keyup can land in the newly focused tab. Exercise actual
    // keydown/keyup pairs, since insertText skips both and xterm can ignore it.
    await page.keyboard.type(value);
    await keys('Enter');
  }
  for (let n = 1; n <= 2; n++) {
    await cmd.click();
    await selected(n).waitFor();
    await prompt.waitFor();
    await active.locator('.xterm-helper-textarea').focus();
    await type('set "SP_SHORTCUT_TAB=' + n + '" && echo SP-READY-' + n);
    await active.locator('.xterm-rows > div').filter({ hasText: new RegExp('^SP-READY-' + n + '\\s*$') }).last().waitFor();
  }
  for (const [chord, n] of [['Control+Tab', 1], ['Control+Shift+Tab', 2]]) {
    await keys(chord);
    await selected(n).waitFor();
    await active.locator('.xterm-helper-textarea:focus').waitFor({ state: 'attached' });
    await type('echo SP-TAB-%SP_SHORTCUT_TAB%');
    await active.locator('.xterm-rows > div').filter({ hasText: new RegExp('^SP-TAB-' + n + '\\s*$') }).last().waitFor();
  }
  await keys('Control+Shift+F');
  const find = active.getByLabel('터미널 출력 검색어', { exact: true });
  await find.fill('SP-TAB-2');
  await find.press('Enter');
  await active.locator('.xterm-find-result-decoration').first().waitFor();
  await find.press('Escape');
  await find.waitFor({ state: 'hidden' });
  for (const n of [2, 1]) {
    page.once('dialog', prompt => prompt.message().includes('CMD ' + n + ' 터미널') ? prompt.accept() : prompt.dismiss());
    await button(page, 'CMD ' + n + ' 터미널 닫기').click();
    await role(page, 'tab', 'CMD ' + n).waitFor({ state: 'detached' });
  }
  await keys('F1');
  await button(dialog, '전체 초기화').click();
  await close('저장');
  await bindings('P');
  await keys('Control+Shift+P');
  await palette.waitFor();
  await keys('Escape');
  await palette.waitFor({ state: 'hidden' });
}

async function main() {
  assert.equal(process.platform, 'win32');
  assert.ok(root && /^[a-z]:[\\/]/i.test(root) && path.resolve(root) !== path.parse(root).root);
  assert.ok(/^http:\/\/127\.0\.0\.1:\d+$/.test(process.env.STACKPORT_CDP_URL));
  const browser = await chromium.connectOverCDP(process.env.STACKPORT_CDP_URL);
  try {
    const [page] = browser.contexts().flatMap(context => context.pages());
    page.setDefaultTimeout(15000);
    const errors = [];
    page.on('pageerror', error => errors.push(String(error)));
    await page.waitForFunction(() => typeof window.__TAURI_INTERNALS__?.invoke === 'function');
    const runtime = await page.evaluate(() => window.__TAURI_INTERNALS__.invoke('get_runtime_info'));
    const data = path.relative(fs.realpathSync.native(root), fs.realpathSync.native(runtime.data_directory));
    assert.ok(data && !path.isAbsolute(data) && data !== '..' && !data.startsWith('..' + path.sep));
    try { await verifyShortcuts(page); }
    catch (error) {
      await page.screenshot({ path: path.join(root, 'keyboard-shortcuts-failure.png') }).catch(() => {});
      throw error;
    }
    assert.deepEqual(errors, []);
    console.log('Shortcut search, narrow dialog, conflict, cancel, save, reload, CMD switching, terminal search and reset passed.');
  } finally { await browser.close(); }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
