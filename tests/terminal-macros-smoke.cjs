// Use a fresh, isolated Windows app and WebView2 profile under STACKPORT_TEST_ROOT.
const { chromium } = require(process.env.STACKPORT_PLAYWRIGHT_PATH || 'playwright');
const assert = require('node:assert/strict');
const path = require('node:path');

const root = process.env.STACKPORT_TEST_ROOT;
const desktop = { width: 1190, height: 790 };
const role = (scope, kind, name) => scope.getByRole(kind, { name, exact: true });
const button = (scope, name) => role(scope, 'button', name);
const invoke = (page, name) => page.evaluate(key => window.__TAURI_INTERNALS__.invoke(key), name);

async function capture(page, dialog, name) {
  for (const narrow of [false, true]) {
    if (narrow) await page.setViewportSize({ width: 365, height: 410 });
    const stage = name + (narrow ? '-narrow' : '');
    await dialog.screenshot({ path: path.join(root, 'terminal-macros-' + stage + '.png') });
    assert.ok(await dialog.evaluate(el => {
      const rect = el.getBoundingClientRect();
      const inside = selector => {
        const element = el.querySelector(selector);
        if (!element) return false;
        const item = element.getBoundingClientRect();
        return item.width > 0 && item.height > 0 && item.left > rect.left && item.right < rect.right &&
          item.top > rect.top && item.bottom < rect.bottom;
      };
      return rect.top >= 0 && rect.left >= 0 && rect.right <= innerWidth && rect.bottom <= innerHeight &&
        inside('.dialog-heading h2') && inside('.macro-footer > :last-child') &&
        (!el.classList.contains('macro-edit') || inside('.macro-secret-notice')) &&
        el.scrollWidth <= el.clientWidth + 1;
    }), 'Macro dialog must fit without horizontal scrolling in ' + stage);
  }
  await page.setViewportSize(desktop);
}

async function verifyMacros(page) {
  const saved = () => invoke(page, 'list_terminal_macros');
  assert.deepEqual(await saved(), []);
  await page.emulateMedia({ colorScheme: 'light' });
  await page.setViewportSize(desktop);
  await button(page, '터미널').click();
  const active = page.locator('.terminal-panel:visible');
  const input = active.locator('.xterm-helper-textarea');
  const rows = active.locator('.xterm-rows');
  const line = hasText => rows.locator(':scope > div').filter({ hasText });
  const tab = index => role(page, 'tab', 'CMD ' + index);
  const modal = name => role(page, 'dialog', name);
  const history = modal('터미널 명령 기록');
  const library = modal('터미널 매크로');
  const entry = name => button(role(library, 'list', '매크로 목록'), name);
  const create = modal('새 매크로');
  const edit = modal('매크로 편집');
  const review = modal('매크로 재생 검토');
  const result = modal('매크로 재생 기록');
  const log = role(result, 'list', '단계별 재생 기록');
  const field = (dialog, label) => role(dialog, 'textbox', label);
  const name = '출력 확인';
  const renamed = '두 단계 출력 확인';
  async function shell(index) {
    await button(page, 'CMD 열기').click();
    await tab(index).waitFor();
    await line(/>\s*$/).first().waitFor();
  }
  async function checkHistoryOff() {
    await button(active, '터미널 명령 기록').click();
    assert.equal(await role(history, 'checkbox', '명령 기록 사용').isChecked(), false);
    assert.equal(await role(history, 'list', '명령 기록 목록').getByRole('listitem').count(), 0);
    await button(history, '닫기').click();
    await history.waitFor({ state: 'detached' });
  }
  async function open() {
    await button(page, '터미널 매크로').click();
    await library.waitFor();
  }
  async function start() {
    await open();
    await button(library, '기록 시작').click();
    await button(page, '기록 중지').waitFor();
  }
  async function echo(value) {
    await input.focus();
    await page.keyboard.insertText('echo ' + value);
    // A long Windows working directory can wrap the command across xterm rows.
    await rows.filter({ hasText: 'echo ' + value }).waitFor();
    await page.keyboard.press('Enter');
    await line(new RegExp('^' + value + '\\s*$')).first().waitFor();
  }

  await shell(1);
  await checkHistoryOff();
  await open();
  await library.getByText('저장한 매크로가 없습니다', { exact: true }).waitFor();
  await capture(page, library, 'empty');
  await button(library, '닫기').click();
  await library.waitFor({ state: 'detached' });
  await start();
  await echo('SP_DISCARDED');
  page.once('dialog', prompt => prompt.accept());
  await button(page, '기록 취소').click();
  await button(page, '기록 중지').waitFor({ state: 'detached' });
  assert.deepEqual(await saved(), []);

  await start();
  await echo('SP_RECORDED_FIRST');
  await echo('password=sample-only-412');
  await echo('SP_RECORDED_LAST');
  await line(/>\s*$/).first().waitFor();
  await input.focus();
  await page.keyboard.press('Control+c');
  await button(page, '기록 중지').click();
  await create.waitFor();
  assert.equal(await role(create, 'combobox', '셸 종류').inputValue(), 'cmd');
  assert.equal(await field(create, '1단계 명령').inputValue(), 'echo SP_RECORDED_FIRST');
  assert.equal(await field(create, '2단계 명령').inputValue(), 'echo SP_RECORDED_LAST');
  assert.equal(await role(create, 'combobox', '3단계 단축키').inputValue(), 'Ctrl+C');
  await button(create, '3단계 삭제').click();
  assert.ok(await create.evaluate(el => !el.innerHTML.includes('sample-only-412') &&
    [...el.querySelectorAll('input, textarea')].every(field => !field.value.includes('sample-only-412'))));
  await field(create, '매크로 이름').fill(name);
  await button(create, '저장').click();
  await entry(name).waitFor();
  const [recorded] = await saved();
  assert.deepEqual(recorded.steps.map(step => step.text), ['echo SP_RECORDED_FIRST', 'echo SP_RECORDED_LAST']);

  await entry(name).click();
  await button(library, '편집').click();
  await field(edit, '매크로 이름').fill(renamed);
  await field(edit, '1단계 명령').fill('echo {{항목}}');
  await field(edit, '1단계 대기 문구').fill('SP_READY');
  await role(edit, 'spinbutton', '1단계 제한 시간').fill('8');
  await field(edit, '2단계 명령').fill('echo SP_FINISHED');
  await field(edit, '2단계 대기 문구').fill('SP_FINISHED');
  await role(edit, 'spinbutton', '2단계 제한 시간').fill('8');
  await capture(page, edit, 'editor');
  await edit.getByText('변수와 대기 문구 사용법', { exact: true }).click();
  await edit.getByText('echo {{이름}} {{개수=20}}', { exact: true }).waitFor();
  await edit.getByText('변수와 대기 문구 사용법', { exact: true }).click();
  await button(edit, '저장').click();
  await entry(renamed).waitFor();
  const [updated] = await saved();
  assert.equal(updated.id, recorded.id);
  assert.ok(updated.revision > recorded.revision);
  assert.deepEqual(updated.steps, [
    { kind: 'command', text: 'echo {{항목}}', waitFor: 'SP_READY', timeoutSeconds: 8 },
    { kind: 'command', text: 'echo SP_FINISHED', waitFor: 'SP_FINISHED', timeoutSeconds: 8 },
  ]);
  await button(library, '닫기').click();
  await library.waitFor({ state: 'detached' });
  await checkHistoryOff();

  await shell(2);
  await tab(1).click();
  await open();
  await entry(renamed).click();
  await role(library, 'combobox', '재생 대상').selectOption({ label: 'CMD 2' });
  await field(library, '항목').fill('SP_READY_723');
  await capture(page, library, 'library');
  await button(library, '재생 검토').click();
  const steps = role(review, 'list', '실행할 단계');
  await steps.getByText('echo SP_READY_723', { exact: true }).waitFor();
  await steps.getByText('echo SP_FINISHED', { exact: true }).waitFor();
  assert.equal(await field(review, '확인 문구').count(), 0);
  await capture(page, review, 'review');
  await button(review, '재생').click();
  await button(result, '목록으로').waitFor();
  assert.equal(await log.getByText('완료', { exact: true }).count(), 2, await log.innerText());
  assert.doesNotMatch(await log.innerText(), /SP_READY_723/);
  await capture(page, result, 'result');
  await button(result, '목록으로').click();
  await entry(renamed).waitFor();
  assert.deepEqual(await saved(), [updated], 'Playback must not persist the supplied variable.');
  await button(library, '닫기').click();
  await library.waitFor({ state: 'detached' });
  assert.equal(await tab(2).getAttribute('aria-selected'), 'true');
  await line(/^SP_FINISHED\s*$/).waitFor();
  const output = (await rows.locator(':scope > div').allTextContents()).map(value => value.trim());
  assert.deepEqual(output.filter(value => /^SP_/.test(value)), ['SP_READY_723', 'SP_FINISHED']);
  await tab(1).click();
  assert.doesNotMatch(await rows.innerText(), /SP_READY_723|SP_FINISHED/);

  await open();
  await entry(renamed).click();
  await button(library, '삭제').click();
  const remove = modal('매크로 삭제');
  await button(remove, '취소').click();
  assert.deepEqual(await saved(), [updated]);
  await button(library, '삭제').click();
  await button(remove, '삭제').click();
  await remove.waitFor({ state: 'detached' });
  assert.deepEqual(await saved(), []);
  await button(library, '닫기').click();
  await library.waitFor({ state: 'detached' });
  for (const number of [2, 1]) {
    page.once('dialog', prompt => prompt.accept());
    await button(page, 'CMD ' + number + ' 터미널 닫기').click();
    await tab(number).waitFor({ state: 'detached' });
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
    const runtime = await invoke(page, 'get_runtime_info');
    const data = path.relative(root, runtime.data_directory);
    assert.ok(!path.isAbsolute(data) && data !== '..' && !data.startsWith('..' + path.sep));
    try { await verifyMacros(page); }
    catch (error) {
      await page.screenshot({ path: path.join(root, 'terminal-macros-failure.png') }).catch(() => {});
      console.error((await page.locator('dialog[open]').allInnerTexts()).join(' ').slice(0, 600));
      throw error;
    }
    assert.deepEqual(errors, []);
    console.log('CMD macro recording, omitted secrets, editing, target selection, sequential playback and deletion passed.');
  } finally { await browser.close(); }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
