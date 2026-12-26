// Use only with a fresh, isolated Windows workspace and WebView2 profile.
const { chromium } = require(process.env.STACKPORT_PLAYWRIGHT_PATH || 'playwright');
const { DatabaseSync } = require('node:sqlite');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = process.env.STACKPORT_TEST_ROOT;
const role = (scope, kind, name) => scope.getByRole(kind, { name, exact: true });
const button = (scope, name) => role(scope, 'button', name);
const selected = (list, name) => list.getByRole('tab', { name, exact: true, selected: true });

async function verify(page, invoke) {
  const names = ['첫 연결', '다른 연결'];
  const project = await invoke('create_project', { name: '단축키와 초안' });
  const folder = fs.mkdtempSync(path.join(root, 'shortcut-sql-'));
  for (const [n, name] of names.entries()) {
    const file = path.join(folder, name + '.sqlite');
    const db = new DatabaseSync(file);
    try { db.exec('CREATE TABLE sample_' + n + ' (id INTEGER PRIMARY KEY)'); }
    finally { db.close(); }
    await invoke('create_sqlite_profile', { projectId: project.id, name, path: file, environment: 'DEV' });
  }
  await page.reload();
  await page.setViewportSize({ width: 1760, height: 960 });
  await page.getByLabel('프로젝트', { exact: true }).selectOption(project.id);
  const explorer = role(page, 'complementary', '작업 공간 탐색기');
  const connections = role(page, 'tablist', '데이터베이스 연결 탭');
  const editor = role(page, 'textbox', 'SQL 쿼리');
  const documents = role(page, 'tablist', 'SQL 문서');
  const drafts = ["SELECT '초안 하나';", "SELECT '둘';\n-- 미저장", "SELECT '셋';"];
  const other = "SELECT '다른 연결의 문서';";
  const connection = n => selected(connections, 'SQLite ' + names[n]);

  async function check(n, number, text) {
    const tab = connection(n);
    await tab.waitFor();
    const pane = role(page, 'tabpanel', names[n]);
    assert.equal(await tab.getAttribute('aria-controls'), await pane.getAttribute('id'));
    await pane.getByText(names[n] + '.sqlite', { exact: false }).waitFor();
    const document = selected(documents, 'SQL ' + number);
    await document.waitFor();
    assert.match(await document.getAttribute('aria-description'), /저장하지 않은 변경/);
    assert.equal(await editor.inputValue(), text);
  }

  await button(explorer, names[0] + ' DEV').click();
  // Three tabs distinguish direction from wrapping, even on the first switch.
  for (const [index, text] of drafts.entries()) {
    if (index) await button(page, '새 SQL 탭').click();
    await selected(documents, 'SQL ' + (index + 1)).waitFor();
    await editor.fill(text);
    await check(0, index + 1, text);
  }
  for (const [key, number] of [['Control+Tab', 1], ['Control+Tab', 2], ['Control+Shift+Tab', 1], ['Control+Shift+Tab', 3]]) {
    await editor.press(key);
    await check(0, number, drafts[number - 1]);
  }

  await button(explorer, names[1] + ' DEV').click();
  await connection(1).waitFor();
  assert.equal(await editor.inputValue(), '');
  await editor.fill(other);
  await check(1, 1, other);
  await connection(1).press('Control+Tab');
  await check(0, 3, drafts[2]);
  assert.equal(await documents.getByRole('tab').count(), 3);
  await connection(0).press('Control+Shift+Tab');
  await check(1, 1, other);
  await connection(1).press('Control+Shift+Tab');
  await check(0, 3, drafts[2]);
  assert.equal(await connections.getByRole('tab').count(), 2);

  await page.keyboard.press('F1');
  const config = role(page, 'dialog', '키보드 단축키');
  for (const [label, key] of [['데이터베이스', 'Control+1'], ['터미널', 'Control+2']]) {
    await button(config, label + ' 단축키 변경').click();
    await page.keyboard.press(key);
  }
  await button(config, '저장').click();
  await config.waitFor({ state: 'hidden' });
  await button(page, '화면 분할').click();
  await button(page, 'CMD 열기').click();
  const terminal = page.locator('.terminal-cell[data-active="true"]:visible');
  await terminal.locator('.xterm-rows > div').filter({ hasText: />\s*$/ }).last().waitFor();
  const terminalInput = await terminal.locator('.xterm-helper-textarea').elementHandle();
  const terminalSearch = page.getByLabel('터미널 출력 검색어', { exact: true });
  await editor.press('Control+Shift+f');
  assert.equal(await terminalSearch.count(), 0);
  assert.ok(await editor.evaluate(node => node === document.activeElement));
  await editor.press('Control+Tab');
  await check(0, 1, drafts[0]);
  assert.ok(await terminalInput.evaluate(node => node.isConnected));
  // Tool switches should leave the existing split in place and recover editor focus.
  const panes = () => page.locator('#workspace-panes > .workspace-pane-slot:visible > div').evaluateAll(nodes => nodes.map(n => n.id));
  const order = await panes();
  assert.deepEqual(order, ['workspace-pane-workspace', 'workspace-pane-terminal']);
  await editor.evaluate(node => node.setSelectionRange(2, 6));
  await editor.press('Control+2');
  await terminal.locator('.xterm-helper-textarea:focus').waitFor({ state: 'attached' });
  assert.deepEqual(await panes(), order);
  await page.keyboard.press('Control+1');
  await page.waitForFunction(() => document.activeElement?.id === 'sql-editor');
  assert.deepEqual(await editor.evaluate(node => [node.selectionStart, node.selectionEnd]), [2, 6]);
  assert.deepEqual(await panes(), order);
  await terminalInput.press('Control+Shift+f');
  await terminalSearch.waitFor();
  await terminalSearch.press('Escape');
  await terminalSearch.waitFor({ state: 'detached' });
  await check(0, 1, drafts[0]);

  await button(page, 'SQL 파일 열기').click();
  const dialog = role(page, 'dialog', 'SQL 파일 열기');
  const input = dialog.getByLabel('SQL 파일 경로');
  await input.press('Control+Tab');
  await input.press('Control+Shift+p');
  await input.press('Control+Shift+f');
  assert.equal(await page.locator('dialog[open]').count(), 1);
  await button(dialog, '취소').click();
  await dialog.waitFor({ state: 'detached' });
  assert.equal(await terminalSearch.count(), 0);
  await check(0, 1, drafts[0]);
  await page.screenshot({ path: path.join(root, 'keyboard-shortcuts-sql.png') });
  await terminalInput.dispose();
  page.once('dialog', prompt => prompt.accept());
  await button(page, 'CMD 1 터미널 닫기').click();
  await terminal.waitFor({ state: 'detached' });
  await check(0, 1, drafts[0]);
}

async function main() {
  assert.equal(process.platform, 'win32');
  assert.ok(root && /^[a-z]:[\\/]/i.test(root) && path.resolve(root) !== path.parse(root).root);
  assert.ok(/^http:\/\/127\.0\.0\.1:\d+$/.test(process.env.STACKPORT_CDP_URL));
  const browser = await chromium.connectOverCDP(process.env.STACKPORT_CDP_URL);
  try {
    const page = browser.contexts().flatMap(context => context.pages())[0];
    page.setDefaultTimeout(15000);
    const errors = [];
    page.on('pageerror', error => errors.push(String(error)));
    await button(page, '명령 팔레트').waitFor();
    const invoke = (command, args) => page.evaluate(({ command, args }) => window.__TAURI_INTERNALS__.invoke(command, args), { command, args });
    const runtime = await invoke('get_runtime_info');
    const data = path.relative(fs.realpathSync.native(root), fs.realpathSync.native(runtime.data_directory));
    assert.ok(data && !path.isAbsolute(data) && data !== '..' && !data.startsWith('..' + path.sep));
    try { await verify(page, invoke); }
    catch (error) {
      await page.screenshot({ path: path.join(root, 'keyboard-shortcuts-sql-failure.png') }).catch(() => {});
      throw error;
    }
    assert.deepEqual(errors, []);
    console.log('SQLite connection and SQL document shortcuts, unsaved drafts, split focus and modal isolation passed.');
  } finally { await browser.close(); }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
