// SP-UI-018 / SP-CN-006. Restore terminal tabs without starting a shell or SSH server.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require(process.env.STACKPORT_PLAYWRIGHT_PATH || 'playwright');
const root = process.env.STACKPORT_TEST_ROOT;
const data = process.env.STACKPORT_DATA_DIR;
const role = (scope, kind, name) => scope.getByRole(kind, { name, exact: true });
const button = (scope, name) => role(scope, 'button', name);

async function verify(page, invoke) {
  const errors = [];
  const opened = [];
  page.on('pageerror', error => errors.push(String(error)));
  page.on('request', request => {
    const { hostname, pathname } = new URL(request.url());
    if (hostname === 'ipc.localhost' &&
        /^\/(?:open_\w*(?:terminal|sftp)|test_ssh_connection|inspect_ssh_host|diagnose_ssh_network)/.test(pathname)) {
      opened.push(pathname);
    }
  });

  const home = await invoke('create_project', { name: '개발 도구' });
  const owner = await invoke('create_project', { name: '물류 운영 인프라' });
  const create = (projectId, name, port) => invoke('create_ssh_profile', { projectId,
    input: { name, host: '127.0.0.1', port, username: 'link_viewer', environment: 'PROD' } });
  const hop = await create(owner.id, 'A 경유 전용', 1);
  const target = await create(owner.id, 'Z 새벽 배포', 2);
  const other = await create(home.id, target.name, 3);
  const selection = { active_number: 2, tabs: [
    { number: 1, pinned: false, launch: { kind: 'local', shell: 'cmd' } },
    { number: 2, pinned: false, launch: { kind: 'ssh', project_id: owner.id, profile_id: target.id,
      name: target.name, hop_ids: [hop.id], with_files: true } },
  ] };
  const record = await invoke('get_workspace_resume');
  const saved = await invoke('save_workspace_resume', { expectedRevision: record.revision, state: {
    project_id: home.id, profile_id: null, explorer_open: true, layout: { kind: 'tool', tool: 'terminal' },
    database_selection: null, terminal_selection: selection, sftp_selection: null, rdp_selection: null, sql_tabs: null,
  } });
  assert.equal(saved.status, 'saved');
  assert.deepEqual((await invoke('get_workspace_resume')).state.terminal_selection, selection);
  await page.reload();

  const project = page.locator('#project-select');
  const tab = role(page, 'tab', 'SSH 2 · ' + target.name);
  const manager = role(page, 'dialog', '터미널 탭 관리');
  const createLink = button(manager, '연결 링크 만들기');
  const links = role(page, 'dialog', '작업 공간 링크');
  const field = links.getByLabel('StackPort 링크', { exact: true });
  const copy = button(links, '링크 복사');
  async function fromTab() {
    await button(page, '터미널 탭 관리').click();
    await createLink.click();
    await links.waitFor();
    await manager.waitFor({ state: 'detached' });
  }

  await button(page, 'SSH 다시 연결').waitFor();
  assert.equal(await tab.getAttribute('aria-selected'), 'true');
  assert.equal(await project.inputValue(), home.id);
  await fromTab();
  await field.waitFor();
  const value = await field.inputValue();
  assert.equal(value, 'stackport://open/' + owner.id + '/ssh/' + target.id);
  assert.ok(!value.includes(hop.id) && !value.includes(other.id));
  assert.equal(await field.isEditable(), false);
  assert.equal(await role(links, 'combobox', '종류').inputValue(), 'ssh');
  assert.equal(await role(links, 'combobox', '대상').locator('option:checked').innerText(), target.name + ' · PROD');
  await links.getByText(owner.name, { exact: true }).waitFor();
  assert.equal(await copy.isEnabled(), true);
  await links.screenshot({ path: path.join(root, 'workspace-ssh-link.png') });
  await button(links, '취소').click();
  await links.waitFor({ state: 'detached' });
  assert.equal(await project.inputValue(), home.id);

  // A restored local tab has no saved SSH profile to share.
  await role(page, 'tab', 'CMD 1').click();
  await button(page, 'CMD 다시 열기').waitFor();
  await button(page, '터미널 탭 관리').click();
  await manager.waitFor();
  assert.equal(await createLink.count(), 0);
  await button(manager, '닫기').click();
  await manager.waitFor({ state: 'detached' });
  await tab.click();

  // A rename in another window must not select the first profile or the same-name profile.
  await invoke('update_ssh_profile', { id: target.id, revision: target.revision, input: {
    name: '변경된 배포 서버', host: target.host, port: target.port, username: target.username, environment: target.environment,
  } });
  await fromTab();
  await links.getByRole('alert').waitFor();
  assert.equal(await field.count(), 0);
  assert.equal(await copy.isDisabled(), true);
  await button(links, '취소').click();
  await links.waitFor({ state: 'detached' });
  assert.equal(await project.inputValue(), home.id);
  assert.equal(await role(page, 'dialog', 'SSH 연결').count(), 0);
  assert.equal(await page.locator('.xterm').count(), 0);
  assert.deepEqual(opened, []);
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
    const info = await invoke('get_runtime_info');
    const workspace = fs.realpathSync.native(info.data_directory);
    assert.equal(path.relative(fs.realpathSync.native(data), workspace), '');
    const relative = path.relative(fs.realpathSync.native(root), workspace);
    assert.ok(relative && !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep));
    assert.deepEqual(await invoke('list_projects'), [], 'Start with a new isolated workspace');
    await verify(page, invoke);
    console.log('Restored SSH link ownership, route omission, local shell exclusion and stale tab rejection passed.');
  } finally { await browser.close(); }
}

run().catch(error => { console.error(error); process.exitCode = 1; });
