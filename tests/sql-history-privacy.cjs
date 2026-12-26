// Use an isolated Windows WebView2 instance and a fresh STACKPORT_TEST_ROOT.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { chromium } = require(process.env.STACKPORT_PLAYWRIGHT_PATH || 'playwright');
const root = process.env.STACKPORT_TEST_ROOT;
const role = (scope, kind, name) => scope.getByRole(kind, { name, exact: true });
const button = (scope, name) => role(scope, 'button', name);

async function verifyHistory(page, invoke) {
  const errors = [];
  page.on('pageerror', error => errors.push(String(error)));
  const file = path.join(root, 'history.sqlite');
  const database = new DatabaseSync(file);
  database.exec('CREATE TABLE contacts (id INTEGER PRIMARY KEY);');
  database.close();
  const project = await invoke('create_project', { name: 'SQL 기록 검증' });
  await invoke('create_sqlite_profile', { projectId: project.id, name: '연락처', path: file, environment: 'DEV' });
  await page.reload();
  await page.getByLabel('프로젝트', { exact: true }).selectOption(project.id);
  await button(role(page, 'complementary', '작업 공간 탐색기'), '연락처 DEV').click();
  const editor = role(page, 'textbox', 'SQL 쿼리');
  const dialog = role(page, 'dialog', '최근 SQL');
  const open = () => button(page, '최근 SQL').click();
  const close = () => button(dialog, '닫기').click();
  const sources = role(dialog, 'checkbox', '이 연결의 SQL 원문 보관');
  const collect = role(dialog, 'checkbox', '실행 기록 수집');
  const records = role(dialog, 'list', '실행 기록 목록').getByRole('listitem');
  const reveal = button(dialog, 'SQL 원문 표시');
  const raw = dialog.getByLabel('실행한 SQL 원문', { exact: true });
  const search = role(dialog, 'searchbox', '실행 기록 검색');
  const status = role(dialog, 'combobox', '실행 결과 필터');
  const alert = role(page, 'alertdialog', '최근 SQL');
  async function execute(value, alias) {
    const sql = "SELECT '" + value + "' AS " + alias + ";";
    await editor.fill(sql);
    await editor.press('Control+Enter');
    await role(page, 'cell', value).waitFor();
    return sql;
  }

  await execute('masked-example', 'contact');
  await page.keyboard.press('Control+Shift+P');
  const palette = role(page, 'dialog', '명령 팔레트');
  await role(palette, 'combobox', '명령 검색').fill('최근 SQL');
  await palette.getByRole('option', { name: /최근 SQL/ }).first().click();
  await dialog.getByText('이 기록은 값을 가린 미리보기로 보관했습니다.').waitFor();
  assert.equal(await sources.isChecked(), false);
  assert.equal(await reveal.count(), 0);
  assert.doesNotMatch(await dialog.textContent(), /masked-example|contact/i);
  await sources.check();
  assert.equal(await reveal.count(), 0);
  await dialog.getByLabel('보관 기간').selectOption('15');
  await close();

  const query = await execute('sensitive@example.test', 'person');
  await open();
  await reveal.waitFor();
  assert.equal(await dialog.getByLabel('보관 기간').inputValue(), '15');
  await search.fill('sensitive');
  await dialog.getByText('검색 조건에 맞는 기록이 없습니다.').waitFor();
  await button(dialog, '필터 초기화').click();
  await reveal.click();
  assert.equal(await raw.textContent(), query);
  await page.evaluate(() => window.dispatchEvent(new Event('blur')));
  await raw.waitFor({ state: 'detached' });
  assert.doesNotMatch(await dialog.textContent(), /sensitive|person/i);
  await close();

  await execute('mock-private', 'password');
  await open();
  await dialog.getByText(/자격 증명이 포함된 것으로/).waitFor();
  assert.doesNotMatch(await dialog.textContent(), /mock-private|password/i);
  assert.equal(await reveal.count(), 0);
  await close();

  await editor.fill('SELECT 1; SELECT id FROM fixture_missing_private_table; SELECT 2;');
  await editor.press('Control+Enter');
  await role(page, 'group', '일괄 실행 결과').getByText(/3개 문장 중 1개 완료/).waitFor();
  await open();
  await dialog.getByText(/3개 문장 중 1개 완료/).waitFor();
  await dialog.getByText('화면에 1개 행').waitFor();
  assert.equal(await records.count(), 4);
  assert.doesNotMatch(await dialog.textContent(), /fixture_missing|masked-example|sensitive|mock-private/i);
  for (const [width, colorScheme, name] of [[1450, 'light', 'sql-history'], [420, 'dark', 'sql-history-narrow']]) {
    await page.setViewportSize({ width, height: 865 });
    await page.emulateMedia({ colorScheme });
    await page.waitForFunction(scheme => document.documentElement.dataset.colorScheme === scheme, colorScheme);
    assert.ok(await dialog.evaluate(node => node.scrollWidth <= node.clientWidth + 1));
    await dialog.screenshot({ path: path.join(root, name + '.png') });
  }
  await page.setViewportSize({ width: 1450, height: 930 });
  await status.selectOption('error');
  assert.equal(await records.count(), 1);
  await button(dialog, '이 기록 지우기').click();
  await button(alert, '취소').click();
  assert.equal(await records.count(), 1);
  await button(dialog, '이 기록 지우기').click();
  await button(alert, '기록 지우기').click();
  await button(dialog, '필터 초기화').click();
  assert.equal(await records.count(), 3);
  await search.fill('select 완료');
  assert.equal(await records.count(), 2);
  await reveal.click();
  assert.equal(await raw.textContent(), query);
  await collect.uncheck();
  assert.ok(await sources.isDisabled());
  assert.equal(await reveal.count(), 0);
  assert.equal(await raw.count(), 0);
  await close();
  await execute('not-collected', 'unused');
  await open();
  await records.first().waitFor();
  assert.equal(await records.count(), 3);
  await collect.check();
  assert.equal(await sources.isChecked(), false);
  await sources.check();
  await records.nth(1).getByRole('button').click();
  assert.equal(await reveal.count(), 0);
  await status.selectOption('error');
  await button(dialog, '이 연결 기록 지우기').click();
  await button(alert, '기록 지우기').click();
  await dialog.getByText('이 연결의 최근 실행 기록이 없습니다.').waitFor();
  await close();
  assert.deepEqual(errors, []);
}

async function run() {
  assert.match(process.env.STACKPORT_CDP_URL, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.ok(root && path.isAbsolute(root) && root !== path.parse(root).root);
  const browser = await chromium.connectOverCDP(process.env.STACKPORT_CDP_URL);
  const [page] = browser.contexts()[0].pages();
  try {
    page.setDefaultTimeout(12_000);
    await page.setViewportSize({ width: 1450, height: 930 });
    await page.emulateMedia({ colorScheme: 'light' });
    await button(page, '명령 팔레트').waitFor();
    const invoke = (name, args) => page.evaluate(({ name, args }) => window.__TAURI_INTERNALS__.invoke(name, args), { name, args });
    const info = await invoke('get_runtime_info');
    const rel = path.relative(fs.realpathSync.native(root), fs.realpathSync.native(info.data_directory));
    assert.ok(rel && !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep));
    await verifyHistory(page, invoke);
    console.log('SQLite session history privacy and filters passed.');
  } catch (error) {
    await page.screenshot({ path: path.join(root, 'sql-history-failure.png') }).catch(() => {});
    throw error;
  } finally { await browser.close(); }
}
run().catch(error => { console.error(error); process.exitCode = 1; });
