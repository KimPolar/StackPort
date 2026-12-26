// Use a new isolated desktop profile. Never open a real browser or write to the host clipboard.
const { chromium } = require(process.env.STACKPORT_PLAYWRIGHT_PATH || 'playwright');
const assert = require('node:assert/strict');
const path = require('node:path');
const root = process.env.STACKPORT_TEST_ROOT;
const role = (scope, kind, name) => scope.getByRole(kind, { name, exact: true });
const button = (scope, name) => role(scope, 'button', name);
const invoke = (page, name) => page.evaluate(key => window.__TAURI_INTERNALS__.invoke(key), name);

async function verifyOutput(page) {
  const desktop = { width: 1150, height: 740 };
  await page.emulateMedia({ colorScheme: 'light' });
  await page.setViewportSize(desktop);
  await button(page, '터미널').click();
  await button(page, 'CMD 열기').click();
  const panel = page.locator('.terminal-panel:visible');
  const input = panel.locator('.xterm-helper-textarea');
  const rows = panel.locator('.xterm-rows > div');
  await rows.filter({ hasText: />\s*$/ }).first().waitFor();
  const echo = async message => {
    await input.focus();
    await page.keyboard.insertText('echo ' + message);
    await page.keyboard.press('Enter');
    await rows.filter({ hasText: message }).last().waitFor();
  };
  const mark = color => panel.locator('[data-terminal-highlight="' + color + '"]').first();
  const settings = role(page, 'dialog', '터미널 출력 강조');
  const edit = () => button(panel, '출력 강조').click();
  const apply = () => button(settings, '모든 탭에 적용').click();
  const save = (locator, name) => locator.screenshot({ path: path.join(root, name + '.png') });
  const search = panel.getByLabel('터미널 출력 검색어');
  const pattern = role(settings, 'textbox', '정규식 1');
  const sessionResult = 'ERROR 502   WARN health   request-429';
  await echo(sessionResult);
  await page.keyboard.press('Control+Shift+F');
  await edit();
  await settings.getByRole('checkbox', { name: /오류/ }).check();
  await settings.getByRole('checkbox', { name: /경고/ }).check();
  await button(settings, '규칙 추가').click();
  await pattern.fill('[');
  await apply();
  await settings.getByRole('alert').waitFor();
  await pattern.fill('request-\\d+');
  await role(settings, 'combobox', '강조 색상 1').selectOption('purple');
  await button(settings, '대소문자 구분 1').click();
  await save(settings, 'highlight-settings');
  await apply();
  await settings.waitFor({ state: 'hidden' });
  await search.and(page.locator(':focus')).waitFor();
  for (const color of ['red', 'amber', 'purple']) await mark(color).waitFor();
  await search.fill('WARN');
  await search.press('Enter');
  await panel.locator('.terminal-search-status').filter({ hasText: '/' }).waitFor();
  await save(panel, 'highlights-search');
  await search.press('Escape');
  await mark('amber').waitFor();
  await echo('request-503');
  await panel.locator('[data-terminal-highlight="purple"]').nth(2).waitFor();

  // Exercise actual xterm cell hit-testing. Find the rendered substring, then use mouse events.
  const url = 'https://example.invalid/status?view=all';
  await echo(url);
  const point = await rows.filter({ hasText: url }).last().evaluate((row, url) => {
    const box = row.getBoundingClientRect();
    const cursor = document.querySelector('.terminal-panel:not([hidden]) .xterm-cursor');
    const width = cursor.getBoundingClientRect().width;
    return { x: box.left + (row.textContent.indexOf(url) + 5.5) * width, y: box.y + box.height / 2 };
  }, url);
  await page.mouse.move(point.x, point.y);
  await page.waitForFunction(() => !!document.querySelector('.xterm-cursor-pointer'));
  await page.mouse.click(point.x, point.y);
  const link = role(page, 'dialog', '터미널 링크 확인');
  await link.waitFor();
  assert.equal(await link.locator('code').textContent(), url);
  assert.equal(await link.locator('bdi').textContent(), 'example.invalid');
  await button(link, '취소').and(page.locator(':focus')).waitFor();
  await save(link, 'link-review');
  // Replace the writer only for this isolated WebView and restore it immediately.
  await page.evaluate(() => Object.defineProperty(navigator.clipboard, 'writeText', {
    configurable: true, value: async text => { window.testLinkCopy = text; },
  }));
  try {
    await button(link, '주소 복사').click();
    await link.getByRole('status').waitFor();
    assert.equal(await page.evaluate(() => window.testLinkCopy), url);
  } finally {
    await page.evaluate(() => { delete navigator.clipboard.writeText; delete window.testLinkCopy; });
  }
  await page.keyboard.press('Escape');
  await input.and(page.locator(':focus')).waitFor();

  await button(page, 'CMD 열기').click();
  await rows.filter({ hasText: />\s*$/ }).first().waitFor();
  await echo('ERROR request-401');
  await mark('red').waitFor();
  await mark('purple').waitFor();
  await role(page, 'tab', 'CMD 1').click();
  await mark('amber').waitFor();
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.keyboard.press('Control+Shift+F');
  await edit();
  await page.setViewportSize({ width: 350, height: 340 });
  await save(settings, 'highlight-narrow-dark');
  assert.ok(await settings.evaluate(el => el.scrollWidth <= el.clientWidth &&
    [...el.querySelectorAll('button')].every(control => control.getBoundingClientRect().right <= innerWidth)));
  await button(settings, '초기화').click();
  await button(settings, '취소').click();
  await page.setViewportSize(desktop);
  await search.fill('request-429');
  await search.press('Enter');
  await panel.locator('.terminal-search-status').filter({ hasText: '/' }).waitFor();
  await mark('purple').waitFor();
  await search.press('Escape');
  await echo('ERROR request-504');
  await mark('red').waitFor();
  await mark('purple').waitFor();
  await page.keyboard.press('Control+Shift+F');
  await edit();
  assert.equal(await pattern.inputValue(), 'request-\\d+');
  await button(settings, '초기화').click();
  await apply();
  await panel.locator('[data-terminal-highlight]').first().waitFor({ state: 'detached' });
  assert.equal(await page.evaluate(() => localStorage.getItem('stackport.terminal.highlights.v1')), null);
  for (const name of ['CMD 2', 'CMD 1']) {
    page.once('dialog', prompt => prompt.accept());
    await button(page, name + ' 터미널 닫기').click();
    await role(page, 'tab', name).waitFor({ state: 'detached' });
  }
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
    try { await verifyOutput(page); }
    catch (error) {
      await page.screenshot({ path: path.join(root, 'output-failure.png') }).catch(() => {});
      throw error;
    }
    assert.deepEqual(errors, []);
    console.log('Terminal highlight settings, live marks, scrollback after resize, tab changes and URL review passed.');
  } finally { await browser.close(); }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
