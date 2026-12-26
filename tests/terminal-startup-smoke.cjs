// Run against a fresh Windows app and WebView2 profile under STACKPORT_TEST_ROOT.
const { chromium } = require(process.env.STACKPORT_PLAYWRIGHT_PATH || 'playwright');
const assert = require('node:assert/strict');
const path = require('node:path');

const root = process.env.STACKPORT_TEST_ROOT;
const desktop = { width: 1190, height: 790 };
const role = (scope, kind, name) => scope.getByRole(kind, { name, exact: true });
const button = (scope, name) => role(scope, 'button', name);
const invoke = (page, name) => page.evaluate(key => window.__TAURI_INTERNALS__.invoke(key), name);

async function capture(page, dialog, stage) {
  for (const narrow of [false, true]) {
    if (narrow) await page.setViewportSize({ width: 365, height: 410 });
    const name = 'terminal-startup-' + stage + (narrow ? '-narrow' : '');
    await dialog.screenshot({ path: path.join(root, name + '.png') });
    assert.ok(await dialog.evaluate(el => {
      const rect = el.getBoundingClientRect();
      const body = el.querySelector('.terminal-startup-body');
      const primary = el.querySelector('.terminal-startup-footer button:last-child').getBoundingClientRect();
      return rect.top >= 0 && rect.left >= 0 && rect.bottom <= innerHeight && rect.right <= innerWidth &&
        el.scrollWidth <= el.clientWidth + 1 && body.scrollWidth <= body.clientWidth + 1 &&
        body.clientHeight > 0 && body.scrollHeight <= body.clientHeight + 1 &&
        primary.top > rect.top && primary.bottom < rect.bottom;
    }), name + ' must fit the viewport and keep the action visible');
  }
  await page.setViewportSize(desktop);
}

async function checkStorage(page, expected) {
  // Wait for the debounced workspace save before inspecting the actual persisted tabs.
  await page.waitForFunction(async number => {
    const record = await window.__TAURI_INTERNALS__.invoke('get_workspace_resume');
    return record.state?.terminal_selection?.active_number === number;
  }, expected.at(-1)[0], { polling: 100 });
  const record = await invoke(page, 'get_workspace_resume');
  assert.doesNotMatch(JSON.stringify(record), /SP_START_/);
  assert.deepEqual(record.state.terminal_selection.tabs, expected.map(([number, shell]) => ({
    number, pinned: false, launch: { kind: 'local', shell },
  })));
  assert.equal(await page.evaluate(() => JSON.stringify([localStorage, sessionStorage]).includes('SP_START_')), false);
}

async function verifyStartup(page) {
  await page.emulateMedia({ colorScheme: 'light' });
  await page.setViewportSize(desktop);
  await button(page, '터미널').click();
  const dialog = role(page, 'dialog', '시작 명령');
  const shell = role(dialog, 'combobox', '셸 종류');
  const field = role(dialog, 'textbox', '실행할 명령');
  const keep = role(dialog, 'checkbox', '종료 후 탭 유지');
  const review = button(dialog, '실행 검토');
  const run = button(dialog, '새 탭에서 실행');
  const manager = role(page, 'dialog', '터미널 탭 관리');
  const tab = name => role(page, 'tab', name);
  const selected = name => page.getByRole('tab', { name, exact: true, selected: true }).waitFor();
  const active = page.locator('.terminal-panel:visible');
  const rows = active.locator('.xterm-rows');
  const line = hasText => rows.locator(':scope > div').filter({ hasText });
  const empty = page.getByText('열린 터미널이 없습니다', { exact: true });
  await empty.waitFor();

  async function edit(kind, text, retain = true) {
    await button(page, '시작 명령').click();
    assert.equal(await field.inputValue(), '');
    assert.ok(await keep.isChecked());
    await shell.selectOption(kind);
    await field.fill(text);
    await keep.setChecked(retain);
  }
  async function preview() {
    const command = await field.inputValue();
    const retain = await keep.isChecked();
    await review.click();
    await run.waitFor();
    assert.equal(await dialog.getByLabel('실행할 명령', { exact: true }).textContent(), command);
    await dialog.getByText(retain ? '종료 후 탭 유지' : '정상 종료 시 탭 닫기', { exact: true }).waitFor();
  }
  async function completed(name, code, output) {
    await selected(name);
    await active.locator('.terminal-exit').filter({ hasText: new RegExp('종료 코드:\\s*' + code + '\\b') }).waitFor();
    if (output) await line(new RegExp('^' + output + '\\s*$')).waitFor();
  }
  async function close(name) {
    page.once('dialog', prompt => prompt.accept());
    await button(page, name + ' 터미널 닫기').click();
    await tab(name).waitFor({ state: 'detached' });
  }
  async function echo(marker) {
    await active.locator('.xterm-helper-textarea').focus();
    await page.keyboard.insertText('echo ' + marker);
    await line('echo ' + marker).first().waitFor();
    await page.keyboard.press('Enter');
    await line(new RegExp('^' + marker + '\\s*$')).waitFor();
  }

  await edit('cmd', 'echo SP_START_CANCEL');
  assert.ok(await field.evaluate(input => {
    const clipboardData = new DataTransfer();
    clipboardData.setData('text/plain', 'echo SP_START_ONE\r\necho SP_START_TWO');
    return !input.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData }));
  }));
  await dialog.getByRole('alert').filter({ hasText: /여러 줄/ }).waitFor();
  assert.equal(await field.inputValue(), 'echo SP_START_CANCEL');
  await field.fill('echo password=SP_START_TEST_ONLY');
  await review.click();
  await dialog.getByRole('alert').filter({ hasText: /민감한 정보/ }).waitFor();
  assert.equal(await run.count(), 0);
  await field.fill('echo SP_START_CANCEL');
  await preview();
  await button(dialog, '닫기').click();
  await dialog.waitFor({ state: 'hidden' });
  await empty.waitFor();

  await edit('cmd', 'echo SP_START_CMD_OK');
  await capture(page, dialog, 'form');
  await preview();
  await capture(page, dialog, 'review');
  await run.click();
  await completed('CMD 1', 0, 'SP_START_CMD_OK');
  await edit('powershell', 'Write-Output SP_START_PS_OK');
  await preview();
  await run.click();
  await completed('PowerShell 2', 0, 'SP_START_PS_OK');
  await checkStorage(page, [[1, 'cmd'], [2, 'powershell']]);

  // A manually closed one-shot tab reopens as a clean, interactive shell.
  await close('CMD 1');
  await button(page, '터미널 탭 관리').click();
  await button(manager, 'CMD 1 다시 열기').click();
  await selected('CMD 3');
  await line(/>\s*$/).first().waitFor();
  await echo('SP_LIVE_BEFORE');
  assert.doesNotMatch(await rows.innerText(), /SP_START_/);
  const liveId = await tab('CMD 3').getAttribute('id');

  await edit('cmd', 'echo SP_START_AUTO', false);
  await preview();
  await button(dialog, '수정').click();
  assert.equal(await shell.inputValue(), 'cmd');
  assert.equal(await field.inputValue(), 'echo SP_START_AUTO');
  assert.equal(await keep.isChecked(), false);
  await preview();
  // The entire lifetime of a successful process can be shorter than one poll.
  const trace = await page.locator('.terminal-tabs').evaluateHandle(list => {
    const changes = [];
    const observer = new MutationObserver(records => {
      for (const record of records) {
        for (const key of ['addedNodes', 'removedNodes']) {
          for (const node of record[key]) {
            const name = node.querySelector?.('[role="tab"]')?.getAttribute('aria-label');
            if (name) changes.push([key, name]);
          }
        }
      }
    });
    observer.observe(list, { childList: true });
    return { observer, changes };
  });
  try {
    await run.click();
    await page.waitForFunction(info => info.changes.length >= 2, trace);
    assert.deepEqual(await trace.evaluate(info => info.changes), [['addedNodes', 'CMD 4'], ['removedNodes', 'CMD 4']]);
  } finally {
    await trace.evaluate(info => info.observer.disconnect());
    await trace.dispose();
  }
  await button(page, '터미널 탭 관리').click();
  await manager.waitFor();
  assert.equal(await button(manager, 'CMD 4 다시 열기').count(), 0);
  await page.keyboard.press('Escape');
  await manager.waitFor({ state: 'hidden' });
  await tab('CMD 3').click();
  assert.equal(await tab('CMD 3').getAttribute('id'), liveId);
  await line(/^SP_LIVE_BEFORE\s*$/).waitFor();
  await echo('SP_LIVE_AFTER');
  assert.doesNotMatch(await rows.innerText(), /SP_START_/);

  await edit('powershell', 'exit 7', false);
  await preview();
  await run.click();
  await completed('PowerShell 5', 7);
  await checkStorage(page, [[2, 'powershell'], [3, 'cmd'], [5, 'powershell']]);
  await tab('PowerShell 2').click();
  await completed('PowerShell 2', 0, 'SP_START_PS_OK');
  for (const name of ['PowerShell 5', 'PowerShell 2', 'CMD 3']) await close(name);
}

async function main() {
  assert.ok(root && process.env.STACKPORT_CDP_URL);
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
    try { await verifyStartup(page); }
    catch (error) {
      await page.screenshot({ path: path.join(root, 'terminal-startup-failure.png') }).catch(() => {});
      console.error((await page.locator('dialog[open], .terminal-panel:visible .terminal-exit').allInnerTexts()).join(' ').slice(0, 600));
      throw error;
    }
    assert.deepEqual(errors, []);
    console.log('One-shot CMD and PowerShell startup, review, exit policy, clean reopen and workspace storage passed.');
  } finally { await browser.close(); }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
