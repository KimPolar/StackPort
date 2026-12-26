/* Run write then read in separate, isolated StackPort processes using the same WebView2 profile. */
const { chromium } = require(process.env.STACKPORT_PLAYWRIGHT_PATH || 'playwright');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const root = process.env.STACKPORT_TEST_ROOT;
const phase = process.env.STACKPORT_THEME_PHASE;
const role = (scope, kind, name) => scope.getByRole(kind, { name, exact: true });
const settings = page => role(page, 'dialog', '화면 설정');
const panel = page => page.locator('.terminal-panel:visible');
const screenshot = (page, name) => page.screenshot({ path: path.join(root, 'terminal-appearance-' + name + '.png') });
const controls = [
  ['combobox', '색상표', 'auto', 'midnight'],
  ['combobox', '글꼴', 'consolas', 'cascadia'],
  ['spinbutton', '글자 크기', '14', '18'],
  ['spinbutton', '줄 높이', '1', '1.3'],
  ['combobox', '커서 모양', 'block', 'bar'],
  ['checkbox', '커서 깜박임', false, true],
  ['checkbox', '시각적 알림', true, false],
  ['checkbox', '합자 사용', false, true],
  ['spinbutton', '스크롤백 줄 수', '10000', '100'],
];

async function expectSettings(dialog, customized) {
  await dialog.getByRole('tab', { name: '터미널', exact: true, selected: true }).waitFor();
  for (const [kind, name, original, changed] of controls) {
    const field = role(dialog, kind, name);
    const value = kind === 'checkbox' ? await field.isChecked() : await field.inputValue();
    assert.equal(value, customized ? changed : original, name);
  }
  const preview = role(dialog, 'region', '터미널 미리보기');
  const style = await preview.evaluate(element => {
    const css = getComputedStyle(element);
    return {
      background: css.backgroundColor, foreground: css.color, family: css.fontFamily, size: css.fontSize,
      height: parseFloat(css.lineHeight), ligatures: css.fontVariantLigatures,
    };
  });
  assert.equal(style.size, customized ? '18px' : '14px');
  assert.match(style.family, customized ? /^"?Cascadia Code/ : /^Consolas/);
  assert.ok(Math.abs(style.height - (customized ? 23.4 : 14)) < 0.1);
  assert.equal(style.ligatures !== 'none', customized);
  if (customized) {
    assert.equal(style.background, 'rgb(18, 27, 42)');
    assert.equal(style.foreground, 'rgb(220, 230, 245)');
    await preview.locator('[data-shape="bar"][data-blink="true"]').waitFor();
  }
  assert.equal(await dialog.getByRole('alert').count(), 0);
  return style;
}

async function openCmd(page, number) {
  await role(page, 'button', 'CMD 열기').click();
  await page.getByRole('tab', { name: 'CMD ' + number, exact: true, selected: true }).waitFor();
  await panel(page).locator('.xterm-rows').getByText(/Microsoft Windows/).first().waitFor();
}

async function command(page, text, result) {
  await panel(page).locator('.xterm-helper-textarea').focus();
  await page.keyboard.type(text);
  await page.keyboard.press('Enter');
  await panel(page).locator('.xterm-rows > div').filter({ hasText: result }).first().waitFor();
}

async function expectLiveTerminal(page, preview) {
  await panel(page).locator('.xterm-helper-textarea').focus();
  await panel(page).locator('.xterm-cursor-bar.xterm-cursor-blink').waitFor({ state: 'attached' });
  await page.waitForFunction(expected => {
    const rows = document.querySelector('.terminal-panel:not([hidden]) .xterm-rows');
    if (!rows?.firstElementChild) return false;
    const style = getComputedStyle(rows);
    return getComputedStyle(rows.closest('.terminal-card')).backgroundColor === expected.background &&
      style.color === expected.foreground && style.fontFamily === expected.family && style.fontSize === expected.size &&
      parseFloat(getComputedStyle(rows.firstElementChild).lineHeight) > parseFloat(expected.size);
  }, preview);
}

async function verifyScrollback(page, existing) {
  await command(page, 'for /L %i in (1,1,250) do @echo SP_HISTORY_%i', /^SP_HISTORY_250\s*$/);
  const file = path.join(root, 'cmd-' + randomUUID() + '.txt');
  await role(panel(page), 'button', '출력 저장').click();
  const dialog = role(page, 'dialog', '터미널 출력 저장');
  await dialog.getByLabel('새 출력 파일 경로').fill(file);
  await role(dialog, 'button', '저장').click();
  await dialog.waitFor({ state: 'detached' });
  const output = fs.readFileSync(file, 'utf8');
  fs.unlinkSync(file);
  const lines = output.split(/\r?\n/).filter(line => /^SP_HISTORY_\d+$/.test(line));
  assert.equal(lines.at(-1), 'SP_HISTORY_250');
  if (existing) assert.equal(lines.length, 250, 'Changing scrollback discarded an existing tab’s history.');
  else assert.ok(lines.length >= 100 && lines.length < 150, 'New tab should keep 100 lines plus the viewport.');
}

async function write(page) {
  await role(role(page, 'navigation', '작업 도구'), 'button', '터미널').click();
  await openCmd(page, 1);
  await command(page, 'set /a SP_SEED=137*193', '26441');
  await openCmd(page, 2);
  await command(page, 'set /a 328*19', '6232');
  await command(page, 'echo left===right', /^left===right\s*$/);

  const opener = role(panel(page), 'button', '터미널 화면 설정');
  await opener.click();
  const dialog = settings(page);
  assert.equal((await expectSettings(dialog, false)).background, 'rgb(252, 254, 252)');
  await role(dialog, 'tab', '터미널').press('ArrowLeft');
  await role(dialog, 'combobox', '테마').selectOption('dark');
  await role(dialog, 'combobox', '화면 밀도').selectOption('compact');
  await role(dialog, 'tab', '일반').press('ArrowRight');
  assert.equal((await expectSettings(dialog, false)).background, 'rgb(23, 37, 35)');
  for (const [kind, name, , changed] of controls) {
    const field = role(dialog, kind, name);
    if (kind === 'checkbox') await field.setChecked(changed);
    else if (kind === 'combobox') await field.selectOption(changed);
    else await field.fill(changed);
  }
  const preview = await expectSettings(dialog, true);
  await screenshot(page, 'settings');
  await role(dialog, 'button', '닫기').click();
  await dialog.waitFor({ state: 'detached' });
  assert.ok(await opener.evaluate(element => element === document.activeElement), 'Lost settings button focus.');
  await expectLiveTerminal(page, preview);
  const rows = panel(page).locator('.xterm-rows');
  await rows.getByText('6232', { exact: false }).first().waitFor();
  await rows.locator('span').filter({ hasText: /^===$/ }).first().waitFor();
  await screenshot(page, 'live');
  await role(page, 'tab', 'CMD 1').click();
  await expectLiveTerminal(page, preview);
  await rows.getByText('26441', { exact: false }).first().waitFor();
  await command(page, 'set /a SP_SEED+27', '26468');
  await role(page, 'tab', 'CMD 2').click();
  await verifyScrollback(page, true);
  await openCmd(page, 3);
  await expectLiveTerminal(page, preview);
  await verifyScrollback(page, false);
  for (const number of [3, 2, 1]) {
    page.once('dialog', confirmation => confirmation.accept());
    await role(page, 'button', 'CMD ' + number + ' 터미널 닫기').click();
    await role(page, 'tab', 'CMD ' + number).waitFor({ state: 'detached' });
  }
}

async function read(page) {
  await page.keyboard.press('Control+Shift+P');
  const search = page.getByRole('combobox', { name: '명령 검색' });
  await search.fill('터미널 화면 설정');
  await page.getByRole('option', { name: /터미널 화면 설정/ }).click();
  const dialog = settings(page);
  await expectSettings(dialog, true);
  await screenshot(page, 'restored');
  await page.setViewportSize({ width: 360, height: 360 });
  const history = role(dialog, 'spinbutton', '스크롤백 줄 수');
  await history.scrollIntoViewIfNeeded();
  const fields = role(dialog, 'tabpanel', '터미널');
  assert.ok(await fields.evaluate(el => el.scrollTop > 0 && el.scrollWidth <= el.clientWidth + 1));
  assert.ok(await history.evaluate(el => {
    const { top, bottom } = el.getBoundingClientRect();
    const viewport = el.closest('[role="tabpanel"]').getBoundingClientRect();
    return top >= viewport.top && bottom <= viewport.bottom;
  }), 'Cannot reach the last field in the small dialog.');
  await screenshot(page, 'compact');
  await role(dialog, 'button', '터미널 기본값 복원').click();
  assert.equal((await expectSettings(dialog, false)).background, 'rgb(23, 37, 35)');
  await role(dialog, 'tab', '일반').click();
  assert.equal(await role(dialog, 'combobox', '테마').inputValue(), 'dark');
  assert.equal(await role(dialog, 'combobox', '화면 밀도').inputValue(), 'compact');
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'detached' });
}

async function main() {
  if (!root || !path.isAbsolute(root)) throw new Error('Set STACKPORT_TEST_ROOT to the isolated test directory.');
  if (!['write', 'read'].includes(phase)) throw new Error('Set STACKPORT_THEME_PHASE to write or read.');
  const browser = await chromium.connectOverCDP(process.env.STACKPORT_CDP_URL || 'http://127.0.0.1:9331');
  try {
    const page = browser.contexts().flatMap(context => context.pages())[0];
    if (!page) throw new Error('No isolated StackPort WebView2 page found.');
    const errors = [];
    page.on('pageerror', error => errors.push(String(error)));
    await page.emulateMedia({ colorScheme: 'light' });
    await page.setViewportSize({ width: 1190, height: 800 });
    await role(page, 'button', '화면 설정').waitFor();
    if (phase === 'write') await write(page);
    else await read(page);
    assert.deepEqual(errors, []);
    console.log('Terminal appearance ' + phase + ' passed.');
  } finally {
    await browser.close();
  }
}

main().catch(error => { console.error(error); process.exit(1); });
