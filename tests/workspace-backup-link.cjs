// SP-UI-018 / SP-CN-006. Run against an empty isolated Windows WebView2 workspace.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require(process.env.STACKPORT_PLAYWRIGHT_PATH || 'playwright');
const root = process.env.STACKPORT_TEST_ROOT;
const role = (scope, kind, name) => scope.getByRole(kind, { name, exact: true });
const button = (scope, name) => role(scope, 'button', name);
const dialog = (page, name) => role(page, 'dialog', name);
const uri = profile => 'stackport://open/' + profile.project_id + '/backup/' + profile.id;

async function seed(invoke) {
  const home = await invoke('create_project', { name: '시작 프로젝트' });
  const project = await invoke('create_project', { name: '물류 백업' });
  const name = '야간 보관';
  const redis = (projectId, name) => invoke('create_redis_profile', { projectId, input: {
    name, host: '127.0.0.1', port: 1, username: '', database: 3, environment: 'PROD', tls: false, ca_path: null,
  } });
  const cache = await redis(project.id, name);
  const foreign = await redis(home.id, '다른 프로젝트 계획');
  const unsaved = await redis(project.id, '계획 없는 연결');
  const archive = await invoke('create_mongo_profile', { projectId: project.id, input: {
    name, uri: 'mongodb://127.0.0.1:1/catalog?directConnection=true', username: null,
    auth_database: null, environment: 'PROD', tls: false, ca_path: null,
  } });
  // Saving a manual plan checks only that these tools exist. Empty placeholders
  // cannot execute, and none of the plans has a scheduled run or credentials.
  const tools = fs.mkdtempSync(path.join(root, 'tools-'));
  for (const file of ['redis-check-rdb.exe', 'mongodump.exe', 'mongorestore.exe']) {
    fs.writeFileSync(path.join(tools, file), '', { flag: 'wx' });
  }
  const directory = fs.mkdtempSync(path.join(root, 'backups-'));
  async function save(profile, prefix, revision = null) {
    const args = { tools, profileId: profile.id, profileRevision: profile.revision, confirmation: 'PROD',
      input: { directory, prefix, revision, retention_days: 7, interval_minutes: null, next_at: null } };
    const { plan } = profile === archive
      ? await invoke('save_mongo_backup_plan', { ...args, database: 'orders' })
      : await invoke('save_redis_backup_plan', { ...args, useSavedPassword: false, includeAllDatabases: true });
    assert.equal(plan.next_at, null);
    return plan.revision;
  }
  const revision = await save(cache, 'cache-original');
  await save(archive, 'orders-archive');
  await save(foreign, 'out-of-scope');
  return { home, project, name, directory, cache, archive, foreign, unsaved, revision, save };
}

async function verify(page, invoke) {
  const { home, project, name, directory, cache, archive, foreign, unsaved, revision, save } = await seed(invoke);
  await page.reload();
  const selector = page.locator('#project-select');
  await selector.selectOption(home.id);
  const links = dialog(page, '작업 공간 링크');
  const review = role(links, 'region', '열기 전 확인');
  const approve = button(links, '열기');
  const check = button(links, '대상 확인');
  const address = links.getByLabel('StackPort 링크', { exact: true });
  const executions = [];
  page.on('request', request => {
    const { hostname, pathname } = new URL(request.url());
    if (hostname === 'ipc.localhost' &&
        /^\/(?:open_(?:redis|mongo)|(?:run|validate)_\w+_backup_plan|\w+_backup_capacity|run_backup_batch)$/.test(pathname)) {
      executions.push(pathname);
    }
  });

  async function openDialog() {
    await page.keyboard.press('Control+Shift+P');
    const palette = dialog(page, '명령 팔레트');
    await role(palette, 'combobox', '명령 검색').fill('작업 공간 링크');
    await palette.getByRole('option', { name: /작업 공간 링크/ }).click();
    await links.waitFor();
  }
  async function paste(value) {
    await openDialog();
    await button(links, '링크 열기').click();
    await address.fill(value);
    await check.click();
  }
  async function cancel(currentProject = home.id) {
    await button(links, '취소').click();
    await links.waitFor({ state: 'detached' });
    assert.equal(await selector.inputValue(), currentProject);
  }
  async function expectReview(engine) {
    await review.waitFor();
    const text = await review.innerText();
    for (const part of [project.name, name, engine, 'PROD', '백업 계획']) assert.ok(text.includes(part), text);
    assert.doesNotMatch(text, /다른 프로젝트 계획|계획 없는 연결|out-of-scope|directConnection|mongodb:\/\//i);
    assert.equal(await dialog(page, engine + ' 백업 계획').count(), 0);
  }
  async function openPlan(engine, prefix) {
    await approve.click();
    await links.waitFor({ state: 'detached' });
    const plan = dialog(page, engine + ' 백업 계획');
    const field = plan.getByLabel('파일 이름 접두어', { exact: true });
    await field.waitFor();
    assert.equal(await selector.inputValue(), project.id);
    assert.equal(await field.inputValue(), prefix);
    assert.equal(await plan.getByLabel('운영 백업 확인').inputValue(), '');
    assert.equal(await button(plan, '지금 백업').isDisabled(), true);
    if (engine === 'Redis') {
      assert.equal(await plan.getByLabel('백업 연결 인증').inputValue(), 'none');
      assert.equal(await plan.getByLabel('서버의 모든 논리 DB를 백업합니다.').isChecked(), true);
    } else {
      assert.equal(await plan.getByLabel('백업 데이터베이스').inputValue(), 'orders');
    }
    await button(plan, '닫기').click();
    await plan.waitFor({ state: 'detached' });
  }

  for (const bad of [uri(unsaved), uri({ ...foreign, project_id: project.id })]) {
    await paste(bad);
    await links.getByRole('alert').waitFor();
    assert.equal(await review.count(), 0);
    await cancel();
  }
  await paste(uri(archive));
  await expectReview('MongoDB');
  await cancel();

  await paste(uri(cache));
  await expectReview('Redis');
  await review.getByText('v' + revision, { exact: true }).waitFor();
  const updated = await save(cache, 'cache-revised', revision);
  assert.ok(updated > revision);
  await approve.click();
  await links.getByRole('alert').waitFor();
  assert.equal(await review.count(), 0);
  assert.equal(await selector.inputValue(), home.id);
  assert.equal(await dialog(page, 'Redis 백업 계획').count(), 0);
  await check.click();
  await expectReview('Redis');
  await review.getByText('v' + updated, { exact: true }).waitFor();
  await openPlan('Redis', 'cache-revised');

  // The two local plans have identical names and environments but distinct engines.
  await openDialog();
  await role(links, 'combobox', '종류').selectOption({ label: '백업 계획' });
  const picker = role(links, 'combobox', '대상');
  await picker.locator('option').filter({ hasText: 'Redis' }).waitFor({ state: 'attached' });
  const options = await picker.locator('option').allTextContents();
  assert.equal(options.length, 2);
  for (const [engine, profile] of [['Redis', cache], ['MongoDB', archive]]) {
    const label = options.find(text => text.includes(engine));
    assert.ok(label && label.includes(name) && label.includes('PROD'), String(options));
    await picker.selectOption({ label: label.trim() });
    assert.equal(await address.inputValue(), uri(profile));
  }
  await button(links, '닫기').click();
  await links.waitFor({ state: 'detached' });
  await paste(uri(archive));
  await expectReview('MongoDB');
  await openPlan('MongoDB', 'orders-archive');

  // Following another project's link must not discard a draft in the history panel.
  await button(page, '작업 기록').click();
  await button(role(page, 'group', '작업 기록 유형'), '백업 배치').click();
  const batches = role(page, 'region', '백업 배치');
  await button(batches, '새 배치').click();
  const draft = role(role(batches, 'form', '새 백업 배치'), 'textbox', '배치 이름');
  const draftName = '물류 백업 편집 중';
  await draft.fill(draftName);
  await paste('stackport://open/' + home.id);
  await review.waitFor();
  assert.ok((await review.innerText()).includes(home.name));
  await approve.click();
  const blocked = links.getByRole('alert');
  await blocked.waitFor();
  assert.match(await blocked.innerText(), /백업 배치/);
  assert.equal(await selector.inputValue(), project.id);
  await cancel(project.id);
  assert.equal(await draft.isVisible(), true);
  assert.equal(await draft.inputValue(), draftName);

  for (const [engine, profile] of [['redis', cache], ['redis', foreign], ['mongo', archive]]) {
    const state = await invoke(engine + '_backup_plan', { profileId: profile.id });
    assert.deepEqual(state.runs, []);
    assert.equal(state.plan.next_at, null);
    if (profile === cache) assert.equal(state.plan.revision, updated);
  }
  assert.deepEqual(executions, []);
  assert.deepEqual(fs.readdirSync(directory), []);
}

async function run() {
  assert.match(process.env.STACKPORT_CDP_URL, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.ok(root && path.isAbsolute(root) && root !== path.parse(root).root);
  const browser = await chromium.connectOverCDP(process.env.STACKPORT_CDP_URL);
  const [page] = browser.contexts()[0].pages();
  const errors = [];
  page.on('pageerror', error => errors.push(String(error)));
  try {
    page.setDefaultTimeout(12000);
    await button(page, '명령 팔레트').waitFor();
    const invoke = (name, args) => page.evaluate(({ name, args }) => window.__TAURI_INTERNALS__.invoke(name, args), { name, args });
    const info = await invoke('get_runtime_info');
    const rel = path.relative(fs.realpathSync.native(root), fs.realpathSync.native(info.data_directory));
    assert.ok(rel && !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep));
    assert.deepEqual(await invoke('list_projects'), [], 'Use a new test workspace');
    await verify(page, invoke);
    assert.deepEqual(errors, []);
    console.log('Redis and MongoDB links checked scope, cancellation, changed plans, manual execution safeguards and batch draft preservation.');
  } finally { await browser.close(); }
}

run().catch(error => { console.error(error); process.exitCode = 1; });
