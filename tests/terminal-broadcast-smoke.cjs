// Only attach to a fresh, isolated Windows app and WebView2 profile.
const { chromium } = require(process.env.STACKPORT_PLAYWRIGHT_PATH || 'playwright');
const assert = require('node:assert/strict');
const path = require('node:path');

const root = process.env.STACKPORT_TEST_ROOT;
const role = (scope, kind, name) => scope.getByRole(kind, { name, exact: true });
const button = (scope, name) => role(scope, 'button', name);
const desktop = { width: 1190, height: 790 };

async function capture(page, dialog, stage) {
  for (const compact of [false, true]) {
    if (compact) await page.setViewportSize({ width: 365, height: 410 });
    const suffix = stage + (compact ? '-narrow' : '');
    await dialog.screenshot({ path: path.join(root, 'terminal-broadcast-' + suffix + '.png') });
    assert.ok(await dialog.evaluate(el => {
      const bounds = el.getBoundingClientRect();
      const panels = el.querySelectorAll('.broadcast-targets, .broadcast-content, .broadcast-footer, pre');
      const action = el.querySelector('.broadcast-footer button:last-child').getBoundingClientRect();
      return bounds.left >= 0 && bounds.top >= 0 && bounds.right <= innerWidth && bounds.bottom <= innerHeight &&
        [el, ...panels].every(panel => panel.scrollWidth <= panel.clientWidth + 1) &&
        action.left >= bounds.left && action.right <= bounds.right && action.bottom <= bounds.bottom;
    }), 'The dialog, target list and actions should fit without horizontal scroll in ' + suffix);
  }
  await page.setViewportSize(desktop);
}

async function verifyBroadcast(page) {
  await page.emulateMedia({ colorScheme: 'light' });
  await page.setViewportSize(desktop);
  await button(page, '터미널').click();
  const names = ['CMD 1', 'PowerShell 2', 'CMD 3'];
  const tabs = names.map(name => role(page, 'tab', name));
  const trigger = button(page, '터미널 동시 입력');
  const dialog = role(page, 'dialog', '터미널 동시 입력');
  const list = role(dialog, 'list', '입력 대상 목록');
  const targets = names.map(name => role(list, 'checkbox', name));
  const text = role(dialog, 'textbox', '동시 입력 내용');
  const enter = role(dialog, 'checkbox', 'Enter 함께 보내기');
  const review = button(dialog, '전송 검토');
  const send = button(dialog, '전송');
  const active = page.locator('.terminal-panel:visible');
  const input = active.locator('.xterm-helper-textarea');
  const rows = active.locator('.xterm-rows');
  const line = hasText => rows.locator(':scope > div').filter({ hasText });

  async function type(value, output) {
    await input.focus();
    await page.keyboard.insertText(value);
    if (output) {
      await page.keyboard.press('Enter');
      await line(output).first().waitFor();
    }
  }
  async function open() {
    await trigger.click();
    await dialog.waitFor();
    assert.equal(await list.getByRole('checkbox').count(), 3);
    for (const target of targets) assert.equal(await target.isChecked(), false);
    assert.equal(await enter.isChecked(), false);
    assert.equal(await text.inputValue(), '');
    await targets[0].check();
    await text.fill('echo SP_DRAFT');
    assert.ok(await review.isDisabled());
    await targets[1].check();
    assert.ok(await review.isEnabled());
    await dialog.getByText('입력 대상 2개', { exact: true }).waitFor();
  }
  async function transmit(command, submit, status) {
    await text.fill(command);
    if (submit) await enter.check();
    await review.click();
    assert.equal(await dialog.getByLabel('전송할 내용', { exact: true }).textContent(), command);
    await dialog.getByText(submit ? /Enter 포함/ : /Enter 제외/).waitFor();
    assert.equal(await list.getByRole('listitem').count(), 2);
    assert.equal(await list.getByText('이 컴퓨터', { exact: true }).count(), 2);
    assert.equal(await list.getByText(names[2], { exact: true }).count(), 0);
    if (!submit) await capture(page, dialog, 'review');
    await send.click();
    await button(dialog, '새 입력').waitFor();
    for (const name of names.slice(0, 2)) {
      const row = list.getByRole('listitem').filter({ hasText: name });
      assert.equal(await row.getByText(status, { exact: true }).count(), 1, await list.innerText());
    }
    if (command === 'echo SP_SENT') await capture(page, dialog, 'sent');
    await button(dialog, '닫기').click();
    await dialog.waitFor({ state: 'detached' });
  }

  for (const [i, name] of names.entries()) {
    await button(page, name.split(' ')[0] + ' 열기').click();
    await tabs[i].waitFor();
    await line(/>\s*$/).first().waitFor();
    assert.equal(await trigger.isDisabled(), i === 0);
  }
  await open();
  // Intercept the original line breaks before a single-line input silently strips them.
  const blocked = await text.evaluate(field => {
    const clipboardData = new DataTransfer();
    clipboardData.setData('text/plain', 'echo SP_FIRST\r\necho SP_SECOND');
    return !field.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData }));
  });
  assert.ok(blocked);
  await dialog.getByRole('alert').filter({ hasText: /여러 줄/ }).waitFor();
  assert.equal(await text.inputValue(), 'echo SP_DRAFT');
  await text.fill('echo password=sample-only-412');
  await review.click();
  await dialog.getByRole('alert').filter({ hasText: /비밀값|민감/ }).waitFor();
  assert.equal(await send.count(), 0);
  await text.fill('echo SP_DRAFT');
  await capture(page, dialog, 'selection');
  await transmit('echo SP_DRAFT', false, '전송됨');

  // Each shell must still be editing the same line. Distinct suffixes prove it was not run.
  for (const [i, suffix] of ['CMD', 'PS'].entries()) {
    await tabs[i].click();
    await line(/echo SP_DRAFT\s*$/).first().waitFor();
    assert.equal(await line(/^SP_DRAFT\s*$/).count(), 0);
    await type('_' + suffix, new RegExp('^SP_DRAFT_' + suffix + '\\s*$'));
  }

  // A nonempty PowerShell prompt must block the clean CMD target as well.
  await type('echo SP_KEEP');
  await line(/echo SP_KEEP\s*$/).first().waitFor();
  await open();
  await transmit('echo SP_BLOCKED', true, '건너뜀');
  await type('_INTACT', /^SP_KEEP_INTACT\s*$/);
  await tabs[0].click();
  // A program waiting for an answer is not a shell prompt. No time-based sleep is needed.
  await type('set /p "SP_TEST_WAIT=SP_BUSY: "', /^SP_BUSY:\s*$/);
  await open();
  await transmit('echo SP_BLOCKED_BUSY', true, '건너뜀');
  await input.focus();
  await page.keyboard.press('Enter');
  await line(/>\s*$/).first().waitFor();
  await type('echo SP_RESUMED', /^SP_RESUMED\s*$/);

  await tabs[2].click();
  await open();
  await transmit('echo SP_SENT', true, '전송됨');
  for (const tab of tabs.slice(0, 2)) {
    await tab.click();
    await line(/^SP_SENT\s*$/).first().waitFor();
    assert.equal(await line(/^SP_SENT\s*$/).count(), 1);
    assert.doesNotMatch(await rows.innerText(), /SP_BLOCKED|sample-only-412|SP_FIRST|SP_SECOND/);
  }
  await tabs[2].click();
  await type('echo SP_UNTOUCHED', /^SP_UNTOUCHED\s*$/);
  assert.doesNotMatch(await rows.innerText(), /SP_DRAFT|SP_SENT|SP_BLOCKED|sample-only-412|SP_FIRST|SP_SECOND/);
  for (const index of [2, 1, 0]) {
    page.once('dialog', prompt => prompt.accept());
    await button(page, names[index] + ' 터미널 닫기').click();
    await tabs[index].waitFor({ state: 'detached' });
    if (index === 1) assert.ok(await trigger.isDisabled());
  }
}

async function main() {
  assert.ok(root && process.env.STACKPORT_CDP_URL);
  const browser = await chromium.connectOverCDP(process.env.STACKPORT_CDP_URL);
  try {
    const page = browser.contexts().flatMap(context => context.pages())[0];
    page.setDefaultTimeout(12000);
    const errors = [];
    page.on('pageerror', error => errors.push(String(error)));
    await page.waitForFunction(() => typeof window.__TAURI_INTERNALS__?.invoke === 'function');
    const runtime = await page.evaluate(() => window.__TAURI_INTERNALS__.invoke('get_runtime_info'));
    const data = path.relative(root, runtime.data_directory);
    assert.ok(!path.isAbsolute(data) && data !== '..' && !data.startsWith('..' + path.sep));
    try { await verifyBroadcast(page); }
    catch (error) {
      await page.screenshot({ path: path.join(root, 'terminal-broadcast-failure.png') }).catch(() => {});
      console.error((await page.locator('dialog[open]').allInnerTexts()).join(' ').slice(0, 600));
      throw error;
    }
    assert.deepEqual(errors, []);
    console.log('Local CMD and PowerShell broadcast, safe review, optional Enter, prompt checks and narrow layouts passed.');
  } finally { await browser.close(); }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
