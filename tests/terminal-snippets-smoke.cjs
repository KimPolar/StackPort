/* Attach only to a fresh, isolated Windows StackPort WebView2 instance. */
const { chromium } = require(process.env.STACKPORT_PLAYWRIGHT_PATH || 'playwright');
const assert = require('node:assert/strict');
const path = require('node:path');

const root = process.env.STACKPORT_TEST_ROOT;
const role = (scope, kind, name) => scope.getByRole(kind, { name, exact: true });
const button = (scope, name) => role(scope, 'button', name);
const dialog = (page, name) => role(page, 'dialog', name);
const invoke = (page, name, args) => page.evaluate(({ name, args }) => window.__TAURI_INTERNALS__.invoke(name, args), { name, args });

async function checkAction(action) {
  await action.waitFor();
  assert.ok(await action.evaluate(element => {
    const { left, top, right, bottom } = element.getBoundingClientRect();
    return element.scrollWidth <= element.clientWidth + 1 && element.scrollHeight <= element.clientHeight + 1 &&
      [left + 5, right - 5].every(x => [top + 5, bottom - 5].every(y => element.contains(document.elementFromPoint(x, y))));
  }), `The ${await action.innerText()} button must remain visible and unobstructed.`);
}

async function checkMultilinePaste(modal, field) {
  const before = await field.inputValue();
  const cancelled = await field.evaluate(element => {
    const clipboardData = new DataTransfer();
    clipboardData.setData('text/plain', 'first\r\nsecond');
    return !element.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData }));
  });
  assert.ok(cancelled, 'The input must reject pasted line breaks before HTML removes them.');
  await modal.getByRole('alert').filter({ hasText: /여러 줄/ }).waitFor();
  assert.equal(await field.inputValue(), before);
}

async function capturePair(page, modal, state, action) {
  const capture = async suffix => {
    await modal.screenshot({ path: path.join(root, `terminal-snippets-${state}${suffix}.png`) });
    assert.ok(await modal.evaluate(element => {
      const rect = element.getBoundingClientRect();
      return rect.left >= 0 && rect.top >= 0 && rect.right <= innerWidth && rect.bottom <= innerHeight &&
        element.scrollWidth <= element.clientWidth + 1;
    }), `The ${state}${suffix} dialog should fit the viewport without horizontal scrolling.`);
    await checkAction(action);
  };
  await capture('');
  const client = await page.context().newCDPSession(page);
  try {
    await client.send('Emulation.setDeviceMetricsOverride', {
      width: 365, height: 410, deviceScaleFactor: 1, mobile: false,
    });
    await page.waitForFunction(() => innerWidth === 365 && innerHeight === 410);
    await capture('-narrow');
    if (state === 'editor') {
      const before = await action.boundingBox();
      await modal.getByText(/템플릿과 기본값은 원문/).scrollIntoViewIfNeeded();
      await checkAction(action);
      assert.deepEqual(await action.boundingBox(), before, 'Scrolling the editor should keep Save in place.');
    }
  } finally {
    await client.send('Emulation.clearDeviceMetricsOverride');
    await client.detach();
  }
}

async function verifySnippets(page) {
  await page.emulateMedia({ colorScheme: 'light' });
  await page.waitForFunction(() => typeof window.__TAURI_INTERNALS__?.invoke === 'function');
  const runtime = await invoke(page, 'get_runtime_info');
  const data = path.relative(root, runtime.data_directory);
  assert.ok(!path.isAbsolute(data) && data !== '..' && !data.startsWith('..' + path.sep),
    'The attached app must use a workspace under STACKPORT_TEST_ROOT.');
  const list = projectId => invoke(page, 'list_terminal_snippets', { projectId });
  assert.deepEqual(await list(null), [], 'Use an isolated app profile with no personal snippets.');
  const project = await invoke(page, 'create_project', { name: '터미널 스니펫 검증' });
  await page.reload();
  await page.getByLabel('프로젝트', { exact: true }).selectOption(project.id);
  await page.waitForFunction(() => document.documentElement.dataset.colorScheme === 'light');
  await button(page, '터미널').click();
  const actions = role(page, 'group', '터미널 작업');
  await button(actions, 'CMD 열기').click();
  await page.getByRole('tab', { name: 'CMD 1', exact: true, selected: true }).waitFor();
  const terminal = page.locator('.terminal-panel:visible');
  const rows = terminal.locator('.xterm-rows');
  const input = terminal.locator('.xterm-helper-textarea');
  await rows.locator(':scope > div').filter({ hasText: />\s*$/ }).first().waitFor();

  const open = button(actions, '터미널 명령 스니펫');
  const library = dialog(page, '터미널 명령 스니펫');
  const scopes = role(library, 'group', '스니펫 저장소');
  const active = name => scopes.getByRole('button', { name, exact: true, pressed: true });
  const entries = role(library, 'group', '스니펫 목록');
  const empty = library.getByText('저장한 스니펫이 없습니다', { exact: true });
  const search = role(library, 'searchbox', '스니펫 검색');
  const create = button(library, '새 스니펫');
  const editor = dialog(page, '새 스니펫');
  const nameField = modal => role(modal, 'textbox', '스니펫 이름');
  const shell = role(editor, 'combobox', '셸 종류');
  const command = role(editor, 'textbox', '명령 템플릿');
  const save = button(editor, '저장');
  const parameter = role(library, 'textbox', '폴더');
  const preview = library.getByLabel('입력 미리보기', { exact: true });
  const insert = button(library, '터미널에 입력');
  const name = '작업 폴더 확인';
  const edited = '작업 폴더 확인 (CMD)';
  const body = 'echo {{폴더=default}} {{폴더=default}}';

  await open.click();
  await active('개인').waitFor();
  await empty.waitFor();
  assert.equal(await insert.count(), 0);
  assert.equal(await search.count(), 0);
  assert.ok((await library.boundingBox()).height < 300, 'The empty library should stay compact.');
  await capturePair(page, library, 'empty', create);
  await create.click();
  await nameField(editor).fill(name);
  await shell.selectOption('cmd');
  await checkMultilinePaste(editor, command);
  await command.fill(body);
  await editor.getByText('매개변수 1개', { exact: true }).waitFor();
  await capturePair(page, editor, 'editor', save);
  await save.click();
  await button(entries, name).waitFor();
  await active('개인').waitFor();
  assert.equal(await parameter.inputValue(), 'default');
  assert.equal(await preview.textContent(), 'echo default default');
  await checkMultilinePaste(library, parameter);
  await parameter.fill('A&B');
  await library.getByRole('alert').filter({ hasText: /CMD/ }).waitFor();
  assert.equal(await insert.isDisabled(), true);
  await parameter.fill('SP19');
  assert.equal(await preview.textContent(), 'echo SP19 SP19');
  await capturePair(page, library, 'list', insert);
  await insert.click();
  await library.waitFor({ state: 'detached' });

  // Appending to the same CMD line proves that the snippet did not submit it.
  await rows.filter({ hasText: /echo\s+SP19\s+SP19/ }).waitFor();
  const premature = rows.locator(':scope > div').filter({ hasText: /^\s*SP19\s+SP19\s*$/ });
  assert.equal(await premature.count(), 0);
  await input.focus();
  await page.keyboard.type('_MANUAL');
  await rows.filter({ hasText: /echo\s+SP19\s+SP19_MANUAL/ }).waitFor();
  await page.keyboard.press('Enter');
  await rows.locator(':scope > div').filter({ hasText: /^\s*SP19\s+SP19_MANUAL\s*$/ }).waitFor();
  assert.equal(await premature.count(), 0);

  await open.click();
  await button(entries, name).waitFor();
  assert.equal(await parameter.inputValue(), 'default', 'Variable edits must stay out of the saved template.');
  await search.fill('목록에 없는 이름');
  await library.getByText('검색 결과가 없습니다', { exact: true }).waitFor();
  assert.equal(await button(entries, name).count(), 0);
  await search.fill('폴더');
  await button(entries, name).click();
  await search.fill('');
  await button(library, '편집').click();
  const edit = dialog(page, '스니펫 편집');
  assert.equal(await role(edit, 'textbox', '명령 템플릿').inputValue(), body);
  await nameField(edit).fill(edited);
  await button(edit, '저장').click();
  await button(entries, edited).waitFor();
  assert.equal(await button(entries, name).count(), 0);
  const personal = await list(null);
  assert.equal(personal.length, 1);
  assert.equal(personal[0].name, edited);

  await button(library, '프로젝트로 복사').click();
  assert.equal(await nameField(editor).inputValue(), edited);
  assert.equal(await command.inputValue(), body);
  await save.click();
  await active('프로젝트').waitFor();
  await button(entries, edited).waitFor();
  const copied = await list(project.id);
  assert.equal(copied.length, 1);
  assert.notEqual(copied[0].id, personal[0].id);
  assert.equal(copied[0].body, body);
  await button(library, '삭제').click();
  await button(dialog(page, '스니펫 삭제'), '삭제').click();
  await active('프로젝트').waitFor();
  await empty.waitFor();
  assert.deepEqual(await list(project.id), []);
  await button(scopes, '개인').click();
  await active('개인').waitFor();
  await button(entries, edited).waitFor();
  assert.deepEqual(await list(null), personal);

  // Read and fill the JSON textareas directly, without touching the clipboard.
  await parameter.fill('TEMP_VALUE');
  await button(library, 'JSON 내보내기').click();
  const exporting = dialog(page, '스니펫 내보내기');
  const jsonField = modal => modal.getByRole('textbox', { name: /^스니펫 JSON/ });
  const json = await jsonField(exporting).inputValue();
  assert.deepEqual(JSON.parse(json), { version: 1, name: edited, shell: 'cmd', body });
  await exporting.getByText('닫기', { exact: true }).click();
  await button(library, 'JSON 가져오기').click();
  const importing = dialog(page, '스니펫 가져오기');
  await jsonField(importing).fill(json);
  await button(importing, '검토').click();
  assert.equal(await nameField(editor).inputValue(), edited);
  assert.equal(await shell.inputValue(), 'cmd');
  assert.equal(await command.inputValue(), body);
  await button(editor, '취소').click();
  await button(entries, edited).waitFor();
  assert.deepEqual(await list(null), personal, 'Cancelling import must not save an extra snippet.');

  // A second window changed this command after the user opened the preview.
  const [previous] = personal;
  await invoke(page, 'save_terminal_snippet', {
    projectId: null, write: {
      kind: 'update', id: previous.id, revision: previous.revision,
      snippet: { name: edited, shell: 'powershell', body: 'Write-Output NEW_VALUE' },
    },
  });
  await insert.click();
  await library.getByRole('alert').filter({ hasText: /새로 고침/ }).waitFor();
  await button(library, '새로 고침').click();
  await library.getByRole('alert').filter({ hasText: /셸이 다릅니다/ }).waitFor();
  assert.equal(await insert.isDisabled(), true);
  await page.keyboard.press('Escape');
  await library.waitFor({ state: 'detached' });
  assert.doesNotMatch(await rows.innerText(), /echo default default|NEW_VALUE/);
  page.once('dialog', confirmation => confirmation.accept());
  await button(page, 'CMD 1 터미널 닫기').click();
  await role(page, 'tab', 'CMD 1').waitFor({ state: 'detached' });

  // The command palette can also manage templates without starting a shell.
  await page.keyboard.press('Control+Shift+P');
  const palette = dialog(page, '명령 팔레트');
  const find = role(palette, 'combobox', '명령 검색');
  await find.fill('터미널 명령 스니펫');
  await palette.getByRole('option', { name: /터미널 명령 스니펫/ }).waitFor();
  await find.press('Enter');
  await button(entries, edited).waitFor();
  await library.getByText('입력 대상 없음', { exact: true }).waitFor();
  assert.equal(await insert.isDisabled(), true);
  await page.keyboard.press('Escape');
  await library.waitFor({ state: 'detached' });
}

async function main() {
  assert.ok(root && process.env.STACKPORT_CDP_URL, 'Set STACKPORT_TEST_ROOT and STACKPORT_CDP_URL for the isolated app.');
  const browser = await chromium.connectOverCDP(process.env.STACKPORT_CDP_URL);
  try {
    const page = browser.contexts().flatMap(context => context.pages())[0];
    assert.ok(page, 'No isolated WebView2 page found.');
    page.setDefaultTimeout(15_000);
    const errors = [];
    page.on('pageerror', error => errors.push(String(error)));
    await verifySnippets(page);
    assert.deepEqual(errors, []);
    console.log('Windows terminal snippets passed (CMD input, saved defaults, scope, JSON and narrow layouts).');
  } finally {
    await browser.close();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
