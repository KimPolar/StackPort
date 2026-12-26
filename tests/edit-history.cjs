const assert = require('node:assert/strict');
const path = require('node:path');

const role = (scope, kind, name) => scope.getByRole(kind, { name, exact: true });
const button = (scope, name) => role(scope, 'button', name);
const field = (scope, name) => scope.getByLabel(name, { exact: true });

async function sqliteHistory(page, invoke, root, profileId, pngHex) {
  const session = await invoke('begin_row_change', { profileId, table: 'products', change: { kind: 'paste' } });
  const rows = [3, 2].map(id => [
    { column: 'id', input: { kind: 'integer', value: String(id) } },
    { column: 'label', input: { kind: 'text', value: 'should-not-leak' } },
  ]);
  const { approval } = await invoke('preview_row_paste', { token: session.token, columns: ['id', 'label'], rows });
  await assert.rejects(invoke('apply_row_paste', { token: session.token, approval, confirmation: 'PROD' }), /롤백/);
  const entries = await invoke('list_edit_history');
  assert.deepEqual(entries.map(entry => entry.status), ['rolled_back', 'committed', 'committed']);
  assert.equal(entries[0].first_row, 2);
  assert.equal(entries[0].statements[0].repetitions, 2);
  assert.equal(entries[0].issue, 'constraint');
  for (const value of ['should-not-leak', '9007199254740993', session.token, approval, pngHex]) {
    assert.equal(JSON.stringify(entries).includes(value), false);
  }
  const audit = await invoke('list_audit_events', { before: null });
  await button(page, '작업 기록').click();
  const tabs = role(page, 'group', '작업 기록 유형');
  await button(tabs, '행 편집 기록').click();
  const view = role(page, 'region', '행 편집 기록');
  const list = role(view, 'group', '편집 목록');
  const detail = role(view, 'region', '편집 상세');
  await detail.getByText('제약조건 위반', { exact: true }).waitFor();
  assert.equal(await list.getByRole('button').count(), 3);
  assert.match(await detail.innerText(), /2번째 행/);
  assert.match(await detail.innerText(), /같은 SQL 2회/);
  assert.match(await detail.innerText(), /ROLLBACK/);
  assert.match(await detail.innerText(), /INSERT OR ABORT/);
  assert.match(await detail.innerText(), /반영 0행/);
  const capture = async name => {
    assert.ok(await view.evaluate(el => [el, ...el.querySelectorAll('section,.edit-history-tools,.edit-history-content,.edit-history-sql,pre')]
      .every(node => node.scrollWidth <= node.clientWidth + 1 && node.getBoundingClientRect().right <= innerWidth + 1)), 'clipped ' + name);
    await view.screenshot({ path: path.join(root, name + '.png') });
  };
  await capture('edit-history');
  await list.getByRole('button').last().click();
  await detail.getByText('커밋 완료', { exact: true }).first().waitFor();
  assert.match(await detail.innerText(), /UPDATE OR ABORT/);
  assert.match(await detail.innerText(), /롤백할 수 없습니다/);
  await field(view, '편집 기록 검색').fill('상품 products');
  assert.equal(await list.getByRole('button').count(), 3);
  await field(view, '데이터베이스 종류').selectOption('postgres');
  await view.getByText('검색 조건에 맞는 편집 기록이 없습니다.').waitFor();
  await field(view, '데이터베이스 종류').selectOption('sqlite');
  await field(view, '편집 결과').selectOption('attention');
  assert.equal(await list.getByRole('button').count(), 1);
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.waitForFunction(() => document.documentElement.dataset.colorScheme === 'dark');
  await page.setViewportSize({ width: 640, height: 1040 });
  await capture('edit-history-narrow');
  await button(view, '기록 지우기').click();
  await button(view, '취소').click();
  assert.equal((await invoke('list_edit_history')).length, 3);
  await button(view, '기록 지우기').click();
  await button(view, '지우기').click();
  await view.getByText('검색 조건에 맞는 편집 기록이 없습니다.').waitFor();
  await field(view, '편집 결과').selectOption('');
  assert.equal(await list.getByRole('button').count(), 2);
  assert.deepEqual((await invoke('list_edit_history')).map(item => item.id), entries.slice(1).map(item => item.id));
  assert.deepEqual(await invoke('list_audit_events', { before: null }), audit);
  await page.setViewportSize({ width: 1440, height: 930 });
  await button(page, '작업 공간으로').click();
  await page.keyboard.press('Control+Shift+P');
  const palette = role(page, 'dialog', '명령 팔레트');
  await role(palette, 'combobox', '명령 검색').fill('행 편집 기록');
  await palette.getByRole('option', { name: /행 편집 기록/ }).first().click();
  await list.getByRole('button').first().waitFor();
  assert.equal(await list.getByRole('button').count(), 2);
}

async function postgresHistory(page, invoke, id, password) {
  const history = async () => (await invoke('list_edit_history')).filter(e => e.engine === 'postgres' && e.profile_id === id);
  const [paste] = await history();
  assert.equal(paste.status, 'committed');
  assert.equal(paste.operation, 'postgres.row.paste');
  assert.match(paste.statements[0].sql, /^INSERT INTO .*clipboard_test/);
  assert.match(paste.statements[0].sql, /\$1/);
  assert.equal(paste.statements[0].rows, paste.affected_rows);
  assert.ok(paste.affected_rows > 1);
  await button(page, '행 추가').click();
  const dialog = role(page, 'dialog', 'PostgreSQL 행 추가');
  await field(dialog, 'id 값').fill('9007199254740993');
  await field(dialog, 'label 값').fill('private-history-test');
  await button(dialog, '행 추가 미리보기').click();
  await field(dialog, '운영 환경 확인 · PROD 입력').fill('PROD');
  await button(dialog, '행 추가 적용').click();
  await dialog.getByRole('alert').filter({ hasText: /제약/ }).waitFor();
  const entries = await history();
  assert.equal(entries[0].issue, 'constraint');
  assert.equal(entries[0].status, 'rolled_back');
  assert.equal(entries[0].affected_rows, 0);
  assert.equal(entries[0].commit_attempted, false);
  for (const value of ['private-history-test', "O'Brien", '9007199254740993', password].filter(Boolean)) {
    assert.ok(!JSON.stringify(entries).includes(value));
  }
  await button(dialog, '취소').click();
  await button(dialog, '변경 버리기').click();
  await dialog.waitFor({ state: 'hidden' });
}

module.exports = { sqliteHistory, postgresHistory };
