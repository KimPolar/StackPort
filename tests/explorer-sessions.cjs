// SP-UI-002, SP-UI-006, SP-UI-007. Navigate an isolated restored workspace without logging in.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require(process.env.STACKPORT_PLAYWRIGHT_PATH || 'playwright');
const root = process.env.STACKPORT_TEST_ROOT;
const data = process.env.STACKPORT_DATA_DIR;
const role = (scope, kind, name) => scope.getByRole(kind, { name, exact: true });
const button = (scope, name) => role(scope, 'button', name);
const privateDetails = /session_viewer|127\.0\.0\.1|경유 전용/i;

async function seed(invoke) {
  const home = await invoke('create_project', { name: '주문 처리' });
  const other = await invoke('create_project', { name: '배송 운영' });
  const create = (projectId, name, port) => invoke('create_ssh_profile', {
    projectId, input: { name, host: '127.0.0.1', port, username: 'session_viewer', environment: 'DEV' },
  });
  const server = await create(home.id, '주문 서버', 1);
  const foreign = await create(other.id, '배송 센터', 2);
  const hop = await create(home.id, '경유 전용', 3);
  const files = { project_id: home.id, profile_id: server.id, name: server.name, hop_ids: [hop.id] };
  const selection = { active_number: 1, tabs: [
    { number: 1, pinned: false, launch: { kind: 'local', shell: 'cmd' } },
    { number: 2, pinned: false, launch: { kind: 'ssh', ...files, with_files: true } },
    { number: 3, pinned: false, launch: { kind: 'ssh', project_id: other.id, profile_id: foreign.id,
      name: foreign.name, hop_ids: [], with_files: false } },
    { number: 4, pinned: false, launch: { kind: 'ssh', ...files, hop_ids: [], with_files: false } },
  ] };
  const record = await invoke('get_workspace_resume');
  const saved = await invoke('save_workspace_resume', { expectedRevision: record.revision, state: {
    project_id: home.id, profile_id: null, explorer_open: true, layout: { kind: 'tool', tool: 'workspace' },
    database_selection: null, terminal_selection: selection, sftp_selection: files, rdp_selection: null, sql_tabs: null,
  } });
  assert.equal(saved.status, 'saved');
  const { state } = await invoke('get_workspace_resume');
  assert.deepEqual(state.terminal_selection, selection);
  assert.deepEqual(state.sftp_selection, files);
  return { home, other, server, foreign };
}

async function verify(page, invoke) {
  const errors = [];
  const launches = [];
  page.on('pageerror', error => errors.push(String(error)));
  page.on('request', request => {
    const { hostname, pathname } = new URL(request.url());
    if (hostname === 'ipc.localhost' &&
        /^\/(?:open_\w*(?:terminal|sftp)|test_ssh_connection|(?:re)?inspect_ssh_host|diagnose_ssh_network|start_ssh_tunnel)/.test(pathname)) {
      launches.push(pathname);
    }
  });
  const { home, other, server, foreign } = await seed(invoke);
  await page.reload();
  const explorer = role(page, 'complementary', '작업 공간 탐색기');
  const project = explorer.locator('#project-select');
  const group = explorer.locator('#explorer-sessions');
  const toggle = button(explorer, '열린 세션');
  const search = role(explorer, 'searchbox', '탐색기 검색');
  const local = 'CMD 1';
  const first = 'SSH 2 · ' + server.name;
  const second = 'SSH 4 · ' + server.name;
  const outside = 'SSH 3 · ' + foreign.name;
  const files = 'SFTP · ' + server.name;
  const row = name => button(group, name + (name === files ? ' 파일 탐색으로 이동' : ' 탭으로 이동'));
  const restored = role(page, 'region', '복원된 SFTP 연결');
  const palette = role(page, 'dialog', '명령 팔레트');
  const query = role(palette, 'combobox', '명령 검색');
  const sessionOptions = palette.getByRole('option').filter({ hasText: '열린 세션' });

  async function checkList(expected, hidden) {
    for (const name of expected) await row(name).waitFor();
    const markup = await group.evaluate(node => node.outerHTML);
    assert.doesNotMatch(markup, privateDetails);
    for (const name of hidden) assert.ok(!markup.includes(name), name + ' must be outside the active project');
    assert.ok(await group.evaluate(node => node.scrollWidth <= node.clientWidth + 1));
  }
  async function checkTab(name) {
    const tab = role(page, 'tab', name);
    await button(role(page, 'tabpanel', name), name === local ? 'CMD 다시 열기' : 'SSH 다시 연결').waitFor();
    assert.equal(await tab.getAttribute('aria-selected'), 'true');
    assert.equal(await role(page, 'tablist', '터미널 목록').getByRole('tab').count(), 4);
    assert.equal(await page.locator('.xterm').count(), 0);
    assert.deepEqual(launches, []);
  }
  async function command(text, name) {
    await page.keyboard.press('Control+Shift+P');
    await query.fill('열린 세션 ' + text);
    const result = sessionOptions.filter({ hasText: name });
    await result.waitFor();
    assert.equal(await sessionOptions.count(), 1);
    assert.equal(await result.getAttribute('aria-selected'), 'true');
    assert.doesNotMatch(await result.innerText(), privateDetails);
    await query.press('Enter');
    await palette.waitFor({ state: 'detached' });
  }

  // The explorer can find tabs before the terminal or file workspace has mounted.
  await checkList([local, first, second, files], [foreign.name]);
  assert.equal(await project.inputValue(), home.id);
  assert.equal(await toggle.getAttribute('aria-controls'), 'explorer-sessions');
  assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
  await toggle.click();
  await group.waitFor({ state: 'hidden' });
  await search.fill('주문 SSH ２');
  await row(first).waitFor();
  for (const name of [local, second, files]) assert.equal(await row(name).isVisible(), false);
  await search.clear();
  await group.waitFor({ state: 'hidden' });
  await toggle.click();
  await search.fill('SFTP 주문');
  await row(files).waitFor();
  assert.equal(await row(first).isVisible(), false);
  for (const term of ['session_viewer', '경유 전용', '127.0.0.1', foreign.name]) {
    await search.fill(term);
    await group.waitFor({ state: 'hidden' });
  }
  await search.clear();

  await row(first).click();
  await checkTab(first);
  for (const colorScheme of ['light', 'dark']) {
    await page.emulateMedia({ colorScheme });
    await page.waitForSelector('html[data-color-scheme="' + colorScheme + '"]');
    await group.scrollIntoViewIfNeeded();
    await explorer.screenshot({ path: path.join(root, 'explorer-sessions-' + colorScheme + '.png') });
  }
  await command('주문 SSH 4', second);
  await checkTab(second);
  await row(files).click();
  await restored.getByText(server.name, { exact: true }).waitFor();
  await restored.getByText(home.name, { exact: true }).waitFor();
  await button(restored, 'SFTP 다시 연결').waitFor();
  assert.equal(await role(page, 'dialog', 'SSH 경유로 SFTP 연결').count(), 0);
  await row(local).click();
  await checkTab(local);

  await project.selectOption(other.id);
  await checkList([local, outside], [server.name]);
  await row(outside).click();
  await checkTab(outside);
  assert.equal(await project.inputValue(), other.id);
  await page.keyboard.press('Control+Shift+P');
  await query.fill('열린 세션');
  await sessionOptions.filter({ hasText: outside }).waitFor();
  assert.equal(await sessionOptions.filter({ hasText: server.name }).count(), 0);
  await query.press('Escape');
  await palette.waitFor({ state: 'detached' });

  await project.selectOption(home.id);
  await checkList([local, first, second, files], [foreign.name]);
  await command('주문 SFTP', files);
  await button(restored, '복원 항목 닫기').click();
  await restored.waitFor({ state: 'hidden' });
  await row(files).waitFor({ state: 'hidden' });
  await row(first).click();
  await checkTab(first);
  assert.equal(await role(page, 'dialog', 'SSH 연결').count(), 0);
  assert.equal(await role(page, 'dialog', 'SFTP 다시 연결').count(), 0);
  assert.deepEqual(launches, [], 'Session navigation must never start shells, SSH, host checks or SFTP');
  assert.deepEqual(errors, []);
}

async function run() {
  assert.match(process.env.STACKPORT_CDP_URL, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.ok(root && path.isAbsolute(root) && root !== path.parse(root).root);
  assert.ok(data && path.isAbsolute(data));
  const browser = await chromium.connectOverCDP(process.env.STACKPORT_CDP_URL);
  const [page] = browser.contexts()[0].pages();
  try {
    page.setDefaultTimeout(12000);
    await page.setViewportSize({ width: 1450, height: 930 });
    await button(page, '명령 팔레트').waitFor();
    const invoke = (name, args) => page.evaluate(({ name, args }) => window.__TAURI_INTERNALS__.invoke(name, args), { name, args });
    const workspace = fs.realpathSync.native((await invoke('get_runtime_info')).data_directory);
    assert.equal(path.relative(fs.realpathSync.native(data), workspace), '');
    const relative = path.relative(fs.realpathSync.native(root), workspace);
    assert.ok(relative && !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep));
    assert.deepEqual(await invoke('list_projects'), [], 'Start with a new isolated workspace');
    await verify(page, invoke);
    console.log('Restored terminal and SFTP navigation, project isolation and no-connection checks passed.');
  } finally { await browser.close(); }
}

run().catch(error => { console.error(error); process.exitCode = 1; });
