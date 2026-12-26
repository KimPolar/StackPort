// Use a new isolated desktop profile. Only print via CDP to a local PDF.
const { chromium } = require(process.env.STACKPORT_PLAYWRIGHT_PATH || 'playwright');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = process.env.STACKPORT_TEST_ROOT;
const role = (scope, kind, name) => scope.getByRole(kind, { name, exact: true });
const button = (scope, name) => role(scope, 'button', name);
const invoke = (page, name) => page.evaluate(key => window.__TAURI_INTERNALS__.invoke(key), name);

async function verifyOutput(page) {
  const desktop = { width: 1150, height: 740 };
  const active = page.locator('.terminal-panel:visible');
  const rows = active.locator('.xterm-rows > div');
  const input = active.locator('.xterm-helper-textarea');
  const dialog = role(page, 'dialog', '터미널 출력 저장');
  const print = role(page, 'dialog', '터미널 출력 인쇄');
  const review = dialog.locator('.terminal-log-review');
  const pathField = dialog.getByLabel('새 출력 파일 경로');
  const output = button(active, '출력 저장');
  const recording = button(active, '기록 중');
  const target = path.join(root, '시간 기록.log');
  const save = (locator, name) => locator.screenshot({ path: path.join(root, name + '.png') });
  const write = async (command, expect) => {
    await input.focus();
    await page.keyboard.insertText(command);
    await page.keyboard.press('Enter');
    await rows.filter({ hasText: expect }).last().waitFor();
  };
  const echo = message => write('echo ' + message, new RegExp('^' + message + '\\s*$'));
  async function closeTab(name) {
    page.once('dialog', prompt => prompt.accept());
    await button(page, name + ' 터미널 닫기').click();
    await role(page, 'tab', name).waitFor({ state: 'detached' });
  }
  async function checkPreview(text, multipage) {
    await print.waitFor();
    const preview = print.getByLabel('인쇄할 내용');
    const sheet = page.locator('body > pre.terminal-print-sheet');
    const documentText = await preview.textContent();
    if (text) assert.equal(documentText, text);
    if (multipage) {
      assert.match(documentText, /SP-SHEET-1\r?\n/);
      assert.match(documentText, /SP-SHEET-200/);
      assert.doesNotMatch(documentText, /SP-OTHER-TAB/);
    }
    assert.equal(await sheet.textContent(), documentText);
    assert.equal(await sheet.isVisible(), false);
    await save(print, multipage ? 'screen-print' : 'log-print');
    await page.evaluate(() => { window.print = () => { window.printText = document.querySelector('body > .terminal-print-sheet').textContent; }; });
    await button(print, '인쇄').click();
    assert.equal(await page.evaluate(() => window.printText), documentText);
    await page.emulateMedia({ media: 'print' });
    try {
      await sheet.waitFor();
      assert.equal(await page.locator('#root').isVisible(), false);
      assert.equal(await page.locator('dialog:visible').count(), 0);
      assert.deepEqual(await page.evaluate(() => Array.from(document.body.children)
        .filter(el => el.getClientRects().length).map(el => el.className)), ['terminal-print-sheet']);
      if (multipage) {
        const cdp = await page.context().newCDPSession(page);
        try {
          const response = await cdp.send('Page.printToPDF', { displayHeaderFooter: false, printBackground: false });
          const pdf = Buffer.from(response.data, 'base64');
          const pages = pdf.toString('latin1').match(/\/Type\s*\/Page\b/g)?.length || 0;
          assert.ok(pages >= 3, 'The long output should paginate completely, got ' + pages + ' pages');
          fs.writeFileSync(path.join(root, 'terminal-print.pdf'), pdf);
          console.log('Printed to an isolated PDF of ' + pages + ' pages.');
        } finally { await cdp.detach(); }
      }
    } finally { await page.emulateMedia({ media: 'screen' }); }
    await button(print, '뒤로').click();
    await sheet.waitFor({ state: 'detached' });
    await dialog.waitFor();
  }
  await page.emulateMedia({ colorScheme: 'light' });
  await page.setViewportSize(desktop);
  await button(page, '터미널').click();
  await button(page, 'CMD 열기').click();
  await rows.filter({ hasText: />\s*$/ }).first().waitFor();
  await echo('SP-PRE-START');
  await output.click();
  await save(dialog, 'output-save');
  await button(dialog, '시간 로그').click();
  await save(dialog, 'log-start');
  await button(dialog, '기록 시작').click();
  await recording.waitFor();
  await echo('SP-FIRST');
  await echo('password=SP-OMIT');
  await echo('한글기록');
  await button(page, 'CMD 열기').click();
  await rows.filter({ hasText: />\s*$/ }).first().waitFor();
  await output.waitFor();
  await echo('SP-OTHER-TAB');
  await role(page, 'tab', 'CMD 1').click();
  await recording.click();
  await button(dialog, '기록 중지').click();
  await review.waitFor();
  const first = await review.textContent();
  assert.match(first, /\[\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z\] SP-FIRST\r?\n/);
  assert.match(first, /한글기록/);
  assert.doesNotMatch(first, /SP-PRE-START|SP-OMIT|SP-OTHER-TAB|echo|password|[a-z]:\\/i);
  await button(dialog, '취소').click();
  await echo('SP-PAUSED');
  await output.click();
  await button(dialog, '이어서 기록').click();
  await echo('SP-RESUMED');
  await recording.click();
  await button(dialog, '기록 중지').click();
  const text = await review.textContent();
  assert.ok(text.startsWith(first));
  assert.match(text, /SP-RESUMED/);
  assert.doesNotMatch(text, /SP-PAUSED/);
  await button(dialog, '취소').click();
  let warning = '';
  page.once('dialog', prompt => { warning = prompt.message(); return prompt.dismiss(); });
  await button(page, 'CMD 1 터미널 닫기').click();
  assert.match(warning, /시간 로그/);
  await output.click();
  await pathField.fill(target);
  await save(dialog, 'time-log');
  await button(dialog, '인쇄 미리보기').click();
  await checkPreview(text, false);
  assert.equal(await pathField.inputValue(), target);
  const conflict = path.join(root, 'existing.log');
  fs.writeFileSync(conflict, 'preserve', { flag: 'wx' });
  await pathField.fill(conflict);
  await button(dialog, '저장').click();
  await dialog.getByRole('alert').waitFor();
  assert.equal(fs.readFileSync(conflict, 'utf8'), 'preserve');
  assert.equal(await review.textContent(), text);
  await pathField.fill(target);
  await button(dialog, '저장').click();
  await dialog.waitFor({ state: 'hidden' });
  assert.equal(fs.readFileSync(target, 'utf8'), text);
  await output.click();
  await button(dialog, '시간 로그').click();
  await button(dialog, '기록 시작').waitFor();
  assert.equal(await review.count(), 0);
  await button(dialog, '돌아가기').click();
  await role(page, 'tab', 'CMD 2').click();
  await output.click();
  await button(dialog, '시간 로그').click();
  await button(dialog, '기록 시작').click();
  await echo('SP-EXIT-LOG');
  await input.focus();
  await page.keyboard.insertText('exit');
  await page.keyboard.press('Enter');
  await active.getByText(/셸이 종료되었습니다/).waitFor();
  await output.click();
  await review.waitFor();
  assert.match(await review.textContent(), /SP-EXIT-LOG/);
  assert.equal(await button(dialog, '이어서 기록').count(), 0);
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.setViewportSize({ width: 350, height: 365 });
  await page.waitForFunction(() => document.documentElement.dataset.colorScheme === 'dark');
  await save(dialog, 'time-log-narrow');
  assert.ok(await dialog.evaluate(el => {
    const footer = el.querySelector('footer');
    return el.scrollWidth <= el.clientWidth && footer.scrollWidth <= footer.clientWidth &&
      footer.getBoundingClientRect().bottom < innerHeight;
  }));
  await button(dialog, '인쇄 미리보기').click();
  await save(print, 'print-narrow');
  await button(print, '뒤로').click();
  page.once('dialog', prompt => prompt.dismiss());
  await button(dialog, '로그 지우기').click();
  assert.match(await review.textContent(), /SP-EXIT-LOG/);
  page.once('dialog', prompt => prompt.accept());
  await button(dialog, '로그 지우기').click();
  await review.waitFor({ state: 'detached' });
  await button(dialog, '돌아가기').click();
  await page.setViewportSize(desktop);
  await page.emulateMedia({ colorScheme: 'light' });
  await role(page, 'tab', 'CMD 1').click();
  await write('for /L %i in (1,1,200) do @echo SP-SHEET-%i', /^SP-SHEET-200\s*$/);
  await output.click();
  await button(dialog, '인쇄 미리보기').click();
  await checkPreview(null, true);
  await button(dialog, '취소').click();
  await closeTab('CMD 2');
  await closeTab('CMD 1');
  await button(page, 'PowerShell 열기').click();
  await rows.filter({ hasText: /^PS .+>\s*$/ }).first().waitFor();
  await output.click();
  await button(dialog, '시간 로그').click();
  await button(dialog, '기록 시작').click();
  await write("[Console]::WriteLine('SP-PS-ONE'); [Console]::WriteLine('SP-PS-TWO')", /^SP-PS-TWO\s*$/);
  await recording.click();
  await button(dialog, '기록 중지').click();
  await review.waitFor();
  const ps = await review.textContent();
  assert.match(ps, /\] SP-PS-ONE\r?\n/);
  assert.match(ps, /\] SP-PS-TWO\r?\n/);
  assert.doesNotMatch(ps, /Console|WriteLine|SP-FIRST|PS [a-z]:/i);
  await button(dialog, '취소').click();
  await closeTab(await page.getByRole('tab', { name: /^PowerShell /, selected: true }).getAttribute('aria-label'));
  const state = await page.evaluate(() => JSON.stringify(localStorage));
  assert.doesNotMatch(state, /SP-FIRST|SP-OMIT|SP-RESUMED|시간 기록\.log/);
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
      await page.screenshot({ path: path.join(root, 'time-log-failure.png') }).catch(() => {});
      throw error;
    }
    assert.deepEqual(errors, []);
    console.log('Timestamped terminal logs, sensitive exclusions, reviewed .log export, print isolation and cleanup passed.');
  } finally { await browser.close(); }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
