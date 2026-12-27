// SP-UI-018 / SP-CN-006. Start the isolated desktop app once for 'seed', then
// restart it on the same workspace with --open <launch.json[STACKPORT_LINK_PHASE]>.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { chromium } = require(process.env.STACKPORT_PLAYWRIGHT_PATH || 'playwright');
const root = process.env.STACKPORT_TEST_ROOT;
const phase = process.env.STACKPORT_LINK_PHASE;
const role = (scope, kind, name) => scope.getByRole(kind, { name, exact: true });
const button = (scope, name) => role(scope, 'button', name);
const dialog = (page, name) => role(page, 'dialog', name);
const targetName = 'A 물류 운영';
const dbName = '물류 집계';
const sshName = '물류 점검 서버';
const modelName = '창고 재고 모형';
const prefix = 'link-backup';
const table = 'launch_shipments';

async function selectAndSave(page, invoke, id) {
  const project = page.locator('#project-select');
  await project.selectOption(id);
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    const { state } = await invoke('get_workspace_resume');
    if (state?.project_id === id && !state.profile_id) return;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error('The home project was not saved for the next launch.');
}

async function seed(page, invoke, descriptor) {
  assert.deepEqual(await invoke('list_projects'), [], 'Start with an empty test workspace');
  assert.ok(!fs.existsSync(descriptor));
  // Make the home project sort last so restoring it requires a persisted selection.
  const home = await invoke('create_project', { name: 'Z 시작 프로젝트' });
  const { id: projectId } = await invoke('create_project', { name: targetName });
  const directory = fs.mkdtempSync(path.join(root, 'launch-'));
  const file = path.join(directory, 'shipments.sqlite');
  const db = new DatabaseSync(file);
  try { db.exec("CREATE TABLE " + table + "(units INTEGER); INSERT INTO " + table + " VALUES (47)"); }
  finally { db.close(); }
  const profile = await invoke('create_sqlite_profile', { projectId, name: dbName, path: file, environment: 'DEV' });
  const output = path.join(directory, 'snapshots');
  fs.mkdirSync(output);
  const saved = await invoke('save_sqlite_backup_plan', {
    profileId: profile.id,
    input: { directory: output, prefix, retention_days: 7, timeout_seconds: 60, retry_limit: 0 },
  });
  assert.equal(saved.plan.next_at, null);
  const ssh = await invoke('create_ssh_profile', { projectId,
    input: { name: sshName, host: '127.0.0.1', port: 1, username: 'link_viewer', environment: 'DEV' },
  });
  const project = 'stackport://open/' + projectId;
  const modelId = await invoke('create_schema_model', { projectId,
    document: { format: 1, kind: 'logical', name: modelName, entities: [], relationships: [] },
  });
  const data = {
    homeId: home.id, projectId, profileId: profile.id, project,
    database: project + '/database/' + profile.id,
    backup: project + '/backup/' + profile.id,
    ssh: project + '/ssh/' + ssh.id,
    model: project + '/model/' + modelId,
    invalid: project + '?sql=fixture-private',
  };
  await page.reload();
  await selectAndSave(page, invoke, home.id);
  fs.writeFileSync(descriptor, JSON.stringify(data, null, 2), { flag: 'wx' });
}

async function verify(page, invoke, data) {
  const links = dialog(page, '작업 공간 링크');
  const review = role(links, 'region', '열기 전 확인');
  const project = page.locator('#project-select');
  const explorer = role(page, 'complementary', '작업 공간 탐색기');
  const plan = dialog(page, 'SQLite 백업 계획');
  const login = dialog(page, 'SSH 연결');
  const approve = button(links, '열기');
  const backup = () => invoke('sqlite_backup_plan', { profileId: data.profileId });
  const executions = [];
  page.on('request', request => {
    const { hostname, pathname } = new URL(request.url());
    if (hostname === 'ipc.localhost' &&
        /^\/(?:open_\w*ssh_terminal|test_ssh_connection|inspect_ssh_host|diagnose_ssh_network|run_sqlite_backup_plan|run_query|run_object_query)$/.test(pathname)) {
      executions.push(pathname);
    }
  });

  await links.waitFor();
  assert.equal(await project.inputValue(), data.homeId);
  assert.equal((await invoke('get_workspace_resume')).state.project_id, data.homeId);
  assert.equal(await page.locator('dialog[open]').count(), 1);
  assert.deepEqual((await backup()).runs, []);
  if (phase === 'invalid') {
    await links.getByRole('alert').waitFor();
    assert.doesNotMatch(await links.evaluate(el => el.outerHTML), /fixture-private|\?sql=/i);
    assert.equal(await review.count(), 0);
    assert.ok(!await approve.isVisible() || await approve.isDisabled());
    await button(links, '취소').click();
    await links.waitFor({ state: 'detached' });
    assert.equal(await project.inputValue(), data.homeId);
  } else {
    await review.waitFor();
    const expected = { project: '프로젝트', database: 'SQLite 연결', backup: 'SQLite 백업 계획', ssh: 'SSH 연결', model: '데이터 모델' };
    const text = await review.innerText();
    assert.ok(text.includes(targetName) && text.includes(expected[phase]), text);
    if (phase !== 'project') assert.ok(text.includes(phase === 'ssh' ? sshName : phase === 'model' ? modelName : dbName), text);
    assert.equal(await role(page, 'region', '모델 문서 편집').count(), 0);
    assert.equal(await project.inputValue(), data.homeId);
    await approve.click();
    await links.waitFor({ state: 'detached' });
    await page.waitForFunction(id => document.querySelector('#project-select')?.value === id, data.projectId);
    if (phase === 'project') {
      await button(explorer, dbName + ' DEV').waitFor();
      assert.equal(await button(explorer, table).count(), 0);
    } else if (phase === 'model') {
      const editor = role(page, 'region', '모델 문서 편집');
      await role(editor, 'heading', modelName).waitFor();
      assert.equal(await editor.getByLabel('모델 이름', { exact: true }).inputValue(), modelName);
    } else if (phase === 'database') {
      await button(explorer, table).waitFor();
    } else if (phase === 'backup') {
      const field = plan.getByLabel('파일 이름 접두어');
      await field.waitFor();
      assert.equal(await field.inputValue(), prefix);
      await button(plan, '닫기').click();
      await plan.waitFor({ state: 'detached' });
    } else if (phase === 'ssh') {
      await login.getByText(sshName, { exact: true }).waitFor();
      for (const [name, value] of [['호스트 또는 IP', '127.0.0.1'], ['포트', '1'], ['사용자 이름', 'link_viewer']]) {
        const input = login.getByLabel(name, { exact: true });
        assert.equal(await input.inputValue(), value);
        assert.equal(await input.isDisabled(), true);
      }
      await button(login, '닫기').click();
      await login.waitFor({ state: 'detached' });
    }
    await selectAndSave(page, invoke, data.homeId);
  }

  // The native request was consumed by the first mount. Reloading the WebView
  // must not bring back the prompt or switch projects a second time.
  assert.equal(await invoke('take_startup_link'), null);
  await page.reload();
  await button(page, '명령 팔레트').waitFor();
  assert.equal(await project.inputValue(), data.homeId);
  assert.deepEqual((await backup()).runs, []);
  assert.equal(await links.count(), 0);
  assert.deepEqual(executions, []);
}

async function run() {
  assert.match(process.env.STACKPORT_CDP_URL, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.ok(root && path.isAbsolute(root) && root !== path.parse(root).root);
  assert.ok(['seed', 'invalid', 'project', 'database', 'backup', 'ssh', 'model'].includes(phase));
  const descriptor = path.join(root, 'launch.json');
  const browser = await chromium.connectOverCDP(process.env.STACKPORT_CDP_URL);
  const [page] = browser.contexts()[0].pages();
  try {
    const errors = [];
    page.on('pageerror', error => errors.push(String(error)));
    page.setDefaultTimeout(12000);
    await page.setViewportSize({ width: 1450, height: 930 });
    await page.locator('#project-select').waitFor();
    const invoke = (name, args) => page.evaluate(({ name, args }) => window.__TAURI_INTERNALS__.invoke(name, args), { name, args });
    const info = await invoke('get_runtime_info');
    const rel = path.relative(fs.realpathSync.native(root), fs.realpathSync.native(info.data_directory));
    assert.ok(rel && !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep));
    if (phase === 'seed') await seed(page, invoke, descriptor);
    else await verify(page, invoke, JSON.parse(fs.readFileSync(descriptor, 'utf8')));
    assert.deepEqual(errors, []);
    console.log('Workspace link launch phase passed:', phase);
  } finally { await browser.close(); }
}

run().catch(error => { console.error(error); process.exitCode = 1; });
