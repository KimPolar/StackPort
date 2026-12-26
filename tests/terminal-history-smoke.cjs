// Only use a fresh Windows app and WebView2 profile under STACKPORT_TEST_ROOT.
const { chromium } = require(process.env.STACKPORT_PLAYWRIGHT_PATH || 'playwright');
const assert = require('node:assert/strict');
const path = require('node:path');

const root = process.env.STACKPORT_TEST_ROOT;
const role = (scope, kind, name) => scope.getByRole(kind, { name, exact: true });
const button = (scope, name) => role(scope, 'button', name);

async function checkHistory(page) {
  await page.waitForFunction(() => typeof window.__TAURI_INTERNALS__?.invoke === 'function');
  const runtime = await page.evaluate(() => window.__TAURI_INTERNALS__.invoke('get_runtime_info'));
  const data = path.relative(root, runtime.data_directory);
  assert.ok(!path.isAbsolute(data) && data !== '..' && !data.startsWith('..' + path.sep));
  await page.emulateMedia({ colorScheme: 'light' });
  await page.setViewportSize({ width: 1190, height: 790 });
  await button(page, '터미널').click();
  const active = page.locator('.terminal-panel:visible');
  const input = active.locator('.xterm-helper-textarea');
  const rows = active.locator('.xterm-rows');
  const library = role(page, 'dialog', '터미널 명령 기록');
  const toggle = role(library, 'checkbox', '명령 기록 사용');
  const list = role(library, 'list', '명령 기록 목록');
  const filter = role(library, 'combobox', '기록 필터');
  const search = role(library, 'searchbox', '명령 검색');
  const insert = button(library, '터미널에 입력');
  const items = list.getByRole('listitem');
  async function open() {
    await button(active, '터미널 명령 기록').click();
    await toggle.waitFor();
  }
  async function close() {
    await page.keyboard.press('Escape');
    await library.waitFor({ state: 'detached' });
  }
  async function shell(name, index) {
    await button(page, name + ' 열기').click();
    await role(page, 'tab', name + ' ' + index).waitFor();
    await rows.locator(':scope > div').filter({ hasText: />\s*$/ }).first().waitFor();
  }
  async function type(command, result) {
    await input.focus();
    await page.keyboard.insertText(command);
    await page.keyboard.press('Enter');
    await rows.locator(':scope > div').filter({ hasText: result }).first().waitFor();
  }
  async function screenshot(suffix) {
    await library.screenshot({ path: path.join(root, 'terminal-history-' + suffix + '.png') });
    assert.ok(await library.evaluate(el => {
      const rect = el.getBoundingClientRect();
      const action = (el.querySelector('.terminal-history-footer button') ??
        el.querySelector('.terminal-history-scope input')).getBoundingClientRect();
      const body = el.querySelector('.terminal-history-body');
      return el.scrollWidth <= el.clientWidth + 1 && body.scrollWidth <= body.clientWidth + 1 &&
        rect.left >= 0 && rect.right <= innerWidth && rect.top >= 0 && rect.bottom <= innerHeight &&
        action.bottom <= rect.bottom && action.right <= rect.right;
    }));
  }

  await shell('CMD', 1);
  await type('echo HISTORY_OFF', /^HISTORY_OFF\s*$/);
  await open();
  assert.equal(await toggle.isChecked(), false);
  assert.equal(await items.count(), 0);
  assert.equal(await search.count(), 0);
  assert.equal(await insert.count(), 0);
  await screenshot('empty');
  await toggle.check();
  await close();
  await type('echo QA_HISTORY_ONE', /^QA_HISTORY_ONE\s*$/);
  await type('echo password=sample-only-145', /^password=sample-only-145\s*$/);
  await type('echo 한글_테스트', /^한글_테스트\s*$/);
  await input.focus();
  await page.keyboard.type('echo CORRECTEDZ');
  await page.keyboard.press('Backspace');
  await page.keyboard.press('Enter');
  await rows.locator(':scope > div').filter({ hasText: /^CORRECTED\s*$/ }).first().waitFor();

  await open();
  await button(list, 'echo CORRECTED').waitFor();
  assert.equal(await items.count(), 4, await library.innerText());
  await button(list, 'echo 한글_테스트').waitFor();
  assert.doesNotMatch(await library.innerHTML(), /sample-only-145|HISTORY_OFF|CORRECTEDZ/);
  await screenshot('cmd');
  await page.setViewportSize({ width: 365, height: 410 });
  await button(list, 'echo QA_HISTORY_ONE').scrollIntoViewIfNeeded();
  await screenshot('compact');
  await page.setViewportSize({ width: 1190, height: 790 });
  await filter.selectOption('masked');
  assert.equal(await items.count(), 1);
  assert.ok(await insert.isDisabled());
  await filter.selectOption('reusable');
  assert.equal(await items.count(), 3);
  await search.fill('qa_history');
  assert.equal(await items.count(), 1);
  await insert.click();
  await library.waitFor({ state: 'detached' });
  await input.focus();
  await page.keyboard.type('_MANUAL');
  await page.keyboard.press('Enter');
  await rows.locator(':scope > div').filter({ hasText: /^QA_HISTORY_ONE_MANUAL\s*$/ }).first().waitFor();

  await shell('CMD', 2);
  await open();
  assert.ok(await toggle.isChecked());
  await button(list, 'echo QA_HISTORY_ONE_MANUAL').waitFor();
  await filter.selectOption('session');
  assert.equal(await items.count(), 0);
  await close();
  await type('echo SECOND_TAB', /^SECOND_TAB\s*$/);
  await open();
  await filter.selectOption('session');
  await button(list, 'echo SECOND_TAB').waitFor();
  assert.equal(await items.count(), 1);
  await button(list, '기록 삭제').click();
  assert.equal(await items.count(), 0);
  await filter.selectOption('all');
  assert.equal(await items.count(), 5);
  await toggle.uncheck();
  await close();
  await type('echo PAUSED_CMD', /^PAUSED_CMD\s*$/);
  await open();
  assert.equal(await items.count(), 5);
  await close();

  await shell('PowerShell', 3);
  await open();
  assert.equal(await items.count(), 0);
  assert.equal(await toggle.isChecked(), false);
  await toggle.check();
  await close();
  await type('Write-Output PS_HISTORY_OK', /^PS_HISTORY_OK\s*$/);
  await open();
  await button(list, 'Write-Output PS_HISTORY_OK').waitFor();
  assert.equal(await items.count(), 1);
  await close();
  await role(page, 'tab', 'CMD 1').click();
  await open();
  assert.equal(await toggle.isChecked(), false);
  assert.equal(await items.count(), 5);
  await search.fill('corrected');
  await button(library, '기록 비우기').click();
  const confirmation = role(page, 'alertdialog', '기록 비우기');
  await button(confirmation, '취소').click();
  assert.equal(await items.count(), 1);
  await button(library, '기록 비우기').click();
  await button(confirmation, '비우기').click();
  assert.equal(await search.count(), 0);
  assert.equal(await items.count(), 0);
  const storage = await page.evaluate(() => JSON.stringify([localStorage, sessionStorage]));
  assert.doesNotMatch(storage, /QA_HISTORY|sample-only-145|PS_HISTORY_OK/);
  await toggle.check();
  await close();

  // The expanded text has no credential label. The sensitive parameter must
  // nonetheless survive paste review as a masking instruction, never as history.
  await page.evaluate(() => window.__TAURI_INTERNALS__.invoke('save_terminal_snippet', {
    projectId: null, write: { kind: 'create', snippet: { name: '민감한 매개변수', body: 'echo {{token}}', shell: 'cmd' } },
  }));
  await button(page, '터미널 명령 스니펫').click();
  const snippets = role(page, 'dialog', '터미널 명령 스니펫');
  await snippets.getByLabel('token', { exact: true }).fill('DEMO_MASK_ONLY');
  await button(snippets, '터미널에 입력').click();
  await button(role(page, 'dialog', '터미널 붙여넣기 확인'), '붙여넣기').click();
  await rows.getByText(/echo DEMO_MASK_ONLY/).waitFor();
  await input.focus();
  await page.keyboard.press('Enter');
  await rows.locator(':scope > div').filter({ hasText: /^DEMO_MASK_ONLY\s*$/ }).first().waitFor();
  await open();
  await button(list, '가려진 명령').waitFor();
  assert.equal(await items.count(), 1);
  assert.doesNotMatch(await library.innerHTML(), /DEMO_MASK_ONLY/);
  assert.ok(await insert.isDisabled());
  await close();

  const wrapped = 'echo ' + 'fragment-'.repeat(19) + '한글-끝';
  await input.focus();
  await page.keyboard.insertText(wrapped);
  await rows.getByText(/한글-끝/).first().waitFor();
  await page.keyboard.press('Enter');
  await rows.getByText(/한글-끝/).nth(1).waitFor();
  await open();
  await button(list, wrapped).waitFor();
  assert.equal(await items.count(), 2);
  await close();
  for (const name of ['PowerShell 3', 'CMD 2', 'CMD 1']) {
    page.once('dialog', confirm => confirm.accept());
    await button(page, name + ' 터미널 닫기').click();
    await role(page, 'tab', name).waitFor({ state: 'detached' });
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
    try { await checkHistory(page); }
    catch (error) {
      await page.screenshot({ path: path.join(root, 'history-failure.png') }).catch(() => {});
      console.error((await page.locator('dialog[open]').allInnerTexts()).join(' ').slice(0, 600));
      throw error;
    }
    assert.deepEqual(errors, []);
    console.log('Windows CMD and PowerShell history, opt-in, masks, search, session scope, insert, cleanup and compact layouts passed.');
  } finally { await browser.close(); }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
