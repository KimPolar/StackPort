const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const role = (scope, kind, name) => scope.getByRole(kind, { name, exact: true });
const button = (scope, name) => role(scope, 'button', name);
const field = (scope, name) => scope.getByLabel(name, { exact: true });
const text = '{"id":9007199254740993,"rate":1.500e-12,"id":"남부  1"}';
const when = '2024-02-29T23:58:09.123456+09:00';

async function verifyTextTools(editor, label) {
  const input = field(editor, label);
  const tools = editor.locator('.cell-text').filter({ has: field(editor.page(), label) });
  const original = await input.inputValue();
  await button(tools, 'JSON').click();
  await input.fill('{"n":}');
  await button(tools, 'JSON 검사').click();
  await tools.getByRole('alert').waitFor();
  assert.equal(await input.inputValue(), '{"n":}');
  await input.fill(text);
  await button(tools, 'JSON 들여쓰기').click();
  assert.match(await input.inputValue(), /\n  "id": 9007199254740993/);
  await button(tools, 'JSON 한 줄로').click();
  assert.equal(await input.inputValue(), text);
  await input.fill(when);
  await button(tools, '날짜').click();
  await tools.locator('input[type=date]').fill('2028-02-29');
  assert.equal(await input.inputValue(), when.replace('2024', '2028'));
  await button(tools, '날짜').click();
  await input.fill(original);
}

async function verifySqlite(page, invoke, root) {
  const { DatabaseSync } = require('node:sqlite');
  const location = path.join(fs.mkdtempSync(path.join(root, 'cell-')), '검증.sqlite');
  const db = new DatabaseSync(location);
  try {
    db.exec('CREATE TABLE products(id INTEGER PRIMARY KEY, detail JSON, updated DATETIME, icon BLOB, large_blob BLOB)');
    db.prepare("INSERT INTO products VALUES(1, ?, ?, x'00FF10', zeroblob(8193))").run(text, when);
    const stored = () => db.prepare('SELECT detail, updated, hex(icon) AS icon, typeof(icon) AS storage FROM products WHERE id=1').get();
    const project = await invoke('create_project', { name: '셀 편집 검증' });
    await invoke('create_sqlite_profile', {
      projectId: project.id, name: '상품', path: location, environment: 'PROD',
    });
    await page.reload();
    await field(page, '프로젝트').selectOption(project.id);
    const explorer = role(page, 'complementary', '작업 공간 탐색기');
    await button(explorer, '상품 PROD').click();
    await button(explorer, 'products').click();
    const editor = role(page, 'dialog', 'SQLite 행 편집');
    const column = role(editor, 'combobox', '변경할 열');
    const value = field(editor, '변경할 값');
    const action = name => button(editor, name);
    async function screenshot(name) {
      assert.ok(await editor.evaluate(el => {
        const box = el.getBoundingClientRect();
        return box.left >= -1 && box.right <= innerWidth + 1 && box.bottom <= innerHeight + 1 &&
          [...el.querySelectorAll('form,.cell-text,.blob-editor')].every(item => item.scrollWidth <= item.clientWidth + 1);
      }), name + ' clipped');
      await editor.screenshot({ path: path.join(root, name + '.png') });
    }
    await button(page, '1행 편집').click();
    await column.selectOption('detail');
    assert.equal(await action('JSON').getAttribute('aria-pressed'), 'true');
    await action('JSON 검사').click();
    await editor.getByText('올바른 JSON입니다.').waitFor();
    await action('JSON 들여쓰기').click();
    const pretty = await value.inputValue();
    assert.match(pretty, /"rate": 1\.500e-12/);
    assert.match(pretty, /"id": 9007199254740993/);
    await screenshot('cell-json');
    await column.selectOption('updated');
    await field(editor, '날짜 선택').fill('2028-02-29');
    assert.equal(await value.inputValue(), when.replace('2024', '2028'));
    await screenshot('cell-date');
    const largeOption = await column.locator('option[value="large_blob"]').evaluate(option => ({
      disabled: option.disabled, description: option.textContent,
    }));
    assert.match(largeOption.description, /8 KiB/);
    assert.equal(largeOption.disabled, true);
    await column.selectOption('icon');
    assert.equal(await role(editor, 'combobox', '새 값의 형식').inputValue(), 'blob');
    assert.equal(await value.inputValue(), '00FF10');
    const file = field(editor, 'BLOB 파일');
    // A file read that resolves after switching columns must not replace an existing draft.
    await file.evaluate(input => {
      const transfer = new DataTransfer();
      const slow = new File([new Uint8Array([1, 2])], 'slow.bin');
      slow.arrayBuffer = () => new Promise(resolve => { window.finishBlob = () => resolve(new Uint8Array([1, 2]).buffer); });
      transfer.items.add(slow);
      input.files = transfer.files;
      input.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await action('읽는 중…').waitFor();
    await column.selectOption('updated');
    await page.evaluate(() => { window.finishBlob(); delete window.finishBlob; });
    assert.equal(await value.inputValue(), when.replace('2024', '2028'));
    await column.selectOption('icon');
    assert.equal(await value.inputValue(), '00FF10');
    await value.fill('0A bC 00');
    assert.equal(await value.inputValue(), '0ABC00');
    await value.fill('ABC');
    await editor.locator('.blob-note [role=alert]').waitFor();
    await action('변경 미리보기').click();
    await editor.locator('.form-error').waitFor();
    assert.equal(stored().icon, '00FF10');
    const large = { name: 'over.bin', mimeType: 'application/octet-stream', buffer: Buffer.alloc(8193) };
    await file.setInputFiles(large);
    await editor.getByText(/최대 8,192바이트/).waitFor();
    assert.equal(await value.inputValue(), 'ABC');
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGMIqIgCAAI+ASOK5tZ4AAAAAElFTkSuQmCC', 'base64');
    await file.setInputFiles({ name: 'sample.png', mimeType: 'image/png', buffer: png });
    await role(editor, 'img', '셀 PNG 미리보기').waitFor();
    const hex = png.toString('hex').toUpperCase();
    assert.equal(await value.inputValue(), hex);
    await screenshot('cell-blob');
    await page.setViewportSize({ width: 465, height: 600 });
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.waitForFunction(() => document.documentElement.dataset.colorScheme === 'dark');
    await editor.locator('.blob-editor').evaluate(el => el.scrollIntoView({ block: 'start' }));
    await screenshot('cell-blob-narrow');
    await page.setViewportSize({ width: 1450, height: 930 });
    await action('변경 미리보기').click();
    await editor.getByText('HEX ' + hex, { exact: true }).waitFor();
    await action('변경 적용').click();
    await editor.getByText('운영 환경을 확인하려면 PROD를 입력하세요.').waitFor();
    assert.equal(stored().icon, '00FF10');
    await field(editor, '운영 환경 확인').fill('PROD');
    await action('변경 적용').click();
    await editor.waitFor({ state: 'hidden' });
    assert.deepEqual({ ...stored() }, { detail: pretty, updated: when.replace('2024', '2028'), icon: hex, storage: 'blob' });
  } finally { db.close(); }
}

async function main() {
  const { chromium } = require(process.env.STACKPORT_PLAYWRIGHT_PATH || 'playwright');
  const root = process.env.STACKPORT_TEST_ROOT;
  assert.equal(process.platform, 'win32');
  assert.ok(root && path.isAbsolute(root) && root !== path.parse(root).root);
  assert.ok(/^http:\/\/127\.0\.0\.1:\d+$/.test(process.env.STACKPORT_CDP_URL));
  const browser = await chromium.connectOverCDP(process.env.STACKPORT_CDP_URL);
  try {
    const [page] = browser.contexts().flatMap(context => context.pages());
    page.setDefaultTimeout(15000);
    const errors = [];
    page.on('pageerror', error => errors.push(String(error)));
    await page.setViewportSize({ width: 1450, height: 930 });
    await page.emulateMedia({ colorScheme: 'light' });
    await button(page, '명령 팔레트').waitFor();
    const invoke = (command, args) => page.evaluate(({ command, args }) => window.__TAURI_INTERNALS__.invoke(command, args), { command, args });
    const runtime = await invoke('get_runtime_info');
    const data = path.relative(fs.realpathSync.native(root), fs.realpathSync.native(runtime.data_directory));
    assert.ok(data && !path.isAbsolute(data) && data !== '..' && !data.startsWith('..' + path.sep));
    try { await verifySqlite(page, invoke, root); }
    catch (error) {
      await page.screenshot({ path: path.join(root, 'cell-failure.png') }).catch(() => {});
      throw error;
    }
    assert.deepEqual(errors, []);
    console.log('SQLite JSON precision, timestamp timezone, HEX validation, PNG, file limit and confirmed BLOB round trip passed.');
  } finally { await browser.close(); }
}

module.exports = { verifyTextTools };
if (require.main === module) main().catch(error => { console.error(error); process.exitCode = 1; });
