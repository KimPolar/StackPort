// SP-UI-007 / SP-UI-018 / SP-CN-006. Use only a fresh Windows WebView2 test workspace.
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require(process.env.STACKPORT_PLAYWRIGHT_PATH || 'playwright');
const root = process.env.STACKPORT_TEST_ROOT;
const data = process.env.STACKPORT_DATA_DIR;
const role = (scope, kind, name) => scope.getByRole(kind, { name, exact: true });
const button = (scope, name) => role(scope, 'button', name);
const dialog = (page, name) => role(page, 'dialog', name);

async function verify(page, invoke) {
  const errors = [];
  page.on('pageerror', error => errors.push(String(error)));
  const home = await invoke('create_project', { name: '시작 프로젝트' });
  const owner = await invoke('create_project', { name: '주문 관리' });
  const projectId = owner.id;
  const document = { format: 1, kind: 'logical', name: '주문 처리 모형', relationships: [], entities: [
    { id: randomUUID(), name: 'private_orders', columns: [
      { id: randomUUID(), name: 'private_reference', data_type: 'INTEGER', required: true, primary_key: true },
    ] },
  ] };
  const otherName = '배송 추적 모형';
  const id = await invoke('create_schema_model', { projectId, document });
  const other = await invoke('create_schema_model', { projectId, document: { ...document, name: otherName, entities: [] } });
  const uri = model => 'stackport://open/' + projectId + '/model/' + model;
  await page.reload();
  const project = page.locator('#project-select');
  await project.selectOption(home.id);
  const palette = dialog(page, '명령 팔레트');
  const links = dialog(page, '작업 공간 링크');
  const review = role(links, 'region', '열기 전 확인');
  const approve = button(links, '열기');
  const editor = role(page, 'region', '모델 문서 편집');
  const nameField = editor.getByLabel('모델 이름', { exact: true });
  const guard = dialog(page, '모델 변경 내용');
  const privateContent = /private_orders|private_reference|초안비공개/;
  const documentReads = [];
  page.on('request', request => {
    const { hostname, pathname } = new URL(request.url());
    if (hostname === 'ipc.localhost' &&
        /^\/(?:open_schema_model|read_schema_model_version|list_schema_model_versions)$/.test(pathname)) {
      documentReads.push(pathname);
    }
  });

  async function command(name) {
    await page.keyboard.press('Control+Shift+P');
    await role(palette, 'combobox', '명령 검색').fill(name);
    const result = palette.getByRole('option').filter({ hasText: name });
    await result.waitFor();
    assert.doesNotMatch(await result.innerText(), privateContent);
    await result.click();
    await palette.waitFor({ state: 'detached' });
  }
  async function inspect(model, name) {
    await command('작업 공간 링크');
    await button(links, '링크 열기').click();
    await links.getByLabel('StackPort 링크', { exact: true }).fill(uri(model));
    await button(links, '대상 확인').click();
    await review.waitFor();
    const text = await review.innerText();
    for (const part of [owner.name, name, '데이터 모델']) assert.ok(text.includes(part), part);
    assert.doesNotMatch(text, privateContent);
  }
  async function rejectChanged() {
    await approve.click();
    await links.getByRole('alert').waitFor();
    assert.equal(await review.count(), 0);
    assert.doesNotMatch(await links.innerText(), privateContent);
    await button(links, '취소').click();
    await links.waitFor({ state: 'detached' });
    assert.equal(await project.inputValue(), home.id);
    assert.equal(await editor.count(), 0);
    assert.deepEqual(documentReads, [], 'A stale review must not read the model document');
  }

  // Advance the saved revision without changing the display name.
  await inspect(id, document.name);
  assert.equal(await project.inputValue(), home.id);
  assert.equal(await invoke('save_schema_model', { projectId, id, expected: 1, stamp: null, document }), 2);
  await rejectChanged();

  // Both snapshots have a draft at revision 2. Only the draft stamp distinguishes them.
  const checkpoint = (stamp, name) => invoke('save_schema_model_draft', {
    projectId, id, expected: 2, stamp, document: { ...document, name },
  });
  const previous = await checkpoint(null, '초안비공개 이전');
  await inspect(id, document.name);
  assert.equal((await review.innerText()).includes(previous), false);
  const restoredName = '초안비공개 최신';
  const latest = await checkpoint(previous, restoredName);
  assert.notEqual(latest, previous);
  await rejectChanged();

  await inspect(id, document.name);
  assert.match(await review.innerText(), /초안/);
  assert.equal((await review.innerText()).includes(latest), false);
  assert.deepEqual(documentReads, []);
  await links.screenshot({ path: path.join(root, 'workspace-model-review.png') });
  await approve.click();
  await links.waitFor({ state: 'detached' });
  await role(editor, 'heading', restoredName).waitFor();
  assert.equal(await project.inputValue(), projectId);
  assert.equal(await nameField.inputValue(), restoredName);
  await editor.getByText('보관된 모델 초안을 열었습니다.', { exact: true }).waitFor();

  // Generated links point to the saved model, and never include a draft stamp or name.
  await command('작업 공간 링크');
  await role(links, 'combobox', '종류').selectOption({ label: '데이터 모델' });
  const choices = role(links, 'combobox', '대상');
  const option = choices.locator('option').filter({ hasText: document.name });
  await option.waitFor({ state: 'attached' });
  await choices.selectOption({ value: await option.getAttribute('value') });
  const field = links.getByLabel('StackPort 링크', { exact: true });
  assert.equal(await field.inputValue(), uri(id));
  assert.equal(await field.isEditable(), false);
  assert.doesNotMatch(await links.innerText(), privateContent);
  await button(links, '취소').click();
  await links.waitFor({ state: 'detached' });

  const editedName = '초안비공개 편집 중';
  await nameField.fill(editedName);
  await command(document.name);
  assert.equal(await guard.count(), 0);
  assert.equal(await nameField.inputValue(), editedName);
  async function keepEditing() {
    await guard.waitFor();
    assert.ok((await guard.innerText()).includes(editedName));
    await button(guard, '계속 편집').click();
    await guard.waitFor({ state: 'detached' });
    assert.equal(await nameField.inputValue(), editedName);
    assert.equal(await role(editor, 'heading', otherName).count(), 0);
  }
  await command(otherName);
  await keepEditing();
  await inspect(other, otherName);
  await approve.click();
  await keepEditing();

  // Explicitly keep the draft and allow the normal model workspace to finish switching.
  await command(otherName);
  await button(guard, '초안 보관').click();
  await guard.waitFor({ state: 'detached' });
  await role(editor, 'heading', otherName).waitFor();
  const kept = await invoke('open_schema_model', { projectId, id });
  assert.equal(kept.revision, 2);
  assert.equal(kept.document.name, document.name);
  assert.equal(kept.draft.document.name, editedName);

  // A different window can change the destination while the user is deciding
  // what to do with the currently edited model.
  await nameField.fill('배송 편집 내용');
  await inspect(id, document.name);
  await approve.click();
  await guard.waitFor();
  await checkpoint(kept.draft.stamp, '초안비공개 외부 수정');
  await button(guard, '초안 보관').click();
  await guard.waitFor({ state: 'detached' });
  await page.getByRole('alert').filter({ hasText: '모델 또는 초안이 변경되었습니다' }).waitFor();
  assert.equal(await editor.count(), 0);
  assert.equal((await invoke('open_schema_model', { projectId, id: other })).draft.document.name, '배송 편집 내용');
  await inspect(id, document.name);
  await approve.click();
  await nameField.waitFor();
  assert.equal(await nameField.inputValue(), '초안비공개 외부 수정');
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
    console.log('Model link revision and draft checks, recovery, palette switching and dirty edit guards passed.');
  } finally { await browser.close(); }
}

run().catch(error => { console.error(error); process.exitCode = 1; });
