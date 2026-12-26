// Run in a new, isolated Windows desktop profile. Use synthetic terminal content only.
const { chromium } = require(process.env.STACKPORT_PLAYWRIGHT_PATH || 'playwright');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { crc32, inflateRawSync } = require('node:zlib');

const root = process.env.STACKPORT_TEST_ROOT;
const role = (scope, kind, name) => scope.getByRole(kind, { name, exact: true });
const button = (scope, name) => role(scope, 'button', name);
const desktop = { width: 1190, height: 790 };

// Check the two small members of this test's archive in memory, without extracting files.
function verifyArchive(file, output, input) {
  const zip = fs.readFileSync(file);
  const expected = new Map([['output.log', output], ['input.jsonl', input]]);
  const end = zip.lastIndexOf(Buffer.from('PK\x05\x06'));
  assert.ok(end > 0);
  assert.equal(zip.readUInt16LE(end + 10), expected.size);
  let pos = zip.readUInt32LE(end + 16);
  for (let i = 0; i < 2; i++) {
    assert.equal(zip.readUInt32LE(pos), 0x02014b50);
    const method = zip.readUInt16LE(pos + 10);
    const length = zip.readUInt32LE(pos + 20);
    const nameLength = zip.readUInt16LE(pos + 28);
    const name = zip.toString('utf8', pos + 46, pos + 46 + nameLength);
    assert.ok(expected.has(name), 'Unexpected or duplicate recording member ' + name);
    const local = zip.readUInt32LE(pos + 42);
    assert.equal(zip.readUInt32LE(local), 0x04034b50);
    const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
    const data = zip.subarray(start, start + length);
    assert.ok(method === 0 || method === 8);
    const bytes = method === 0 ? data : inflateRawSync(data, { maxOutputLength: 65536 });
    assert.equal(crc32(bytes), zip.readUInt32LE(pos + 16));
    assert.deepEqual(bytes, Buffer.from(expected.get(name), 'utf8'), name + ' differs from its review');
    expected.delete(name);
    pos += 46 + nameLength + zip.readUInt16LE(pos + 30) + zip.readUInt16LE(pos + 32);
  }
  assert.equal(expected.size, 0);
}

function verifyEvents(raw, types) {
  assert.ok(raw.endsWith('\r\n'));
  const events = raw.slice(0, -2).split('\r\n').map(line => JSON.parse(line));
  assert.deepEqual(events.map(event => event.type), types);
  for (const event of events) {
    assert.deepEqual(Object.keys(event).sort(), ['at', 'type']);
    assert.equal(new Date(event.at).toISOString(), event.at);
  }
  assert.doesNotMatch(raw, /SP-|password|echo|[a-z]:\\/i);
}

async function verifyRecording(page) {
  const active = page.locator('.terminal-panel:visible');
  const input = active.locator('.xterm-helper-textarea');
  const rows = active.locator('.xterm-rows');
  const line = hasText => rows.locator(':scope > div').filter({ hasText }).first();
  const dialog = role(page, 'dialog', '터미널 출력 저장');
  const commands = role(dialog, 'checkbox', '명령 제출 기록');
  const shortcuts = role(dialog, 'checkbox', 'Ctrl+C·Ctrl+L 기록');
  const review = dialog.locator('.terminal-log-review');
  const field = dialog.getByLabel('새 출력 파일 경로');
  const open = button(active, '출력 저장');
  const recording = button(active, '기록 중');
  const screenshot = name => dialog.screenshot({ path: path.join(root, 'recording-' + name + '.png') });
  async function echo(value) {
    await input.focus();
    await page.keyboard.insertText('echo ' + value);
    // The command can wrap in a long test directory. Wait for its visible echo before Enter.
    await rows.filter({ hasText: 'echo ' + value }).waitFor();
    await page.keyboard.press('Enter');
    await line(new RegExp('^' + value + '\\s*$')).waitFor();
    await line(/>\s*$/).waitFor();
  }
  async function stop() {
    await recording.click();
    await button(dialog, '기록 중지').click();
    await review.waitFor();
    return review.textContent();
  }
  async function inspectEvents(types) {
    await button(dialog, '입력 이벤트').click();
    const summary = await review.textContent();
    assert.match(summary, /명령 제출/);
    assert.match(summary, /Ctrl\+C/);
    assert.doesNotMatch(summary, /SP-FIRST|SP-RESUMED|SP-OMIT|password=|echo /i);
    if (types.length === 2) await screenshot('summary');
    await button(dialog, 'JSONL 원문').click();
    const raw = await review.textContent();
    verifyEvents(raw, types);
    return raw;
  }

  await page.emulateMedia({ colorScheme: 'light' });
  await page.setViewportSize(desktop);
  await button(page, '터미널').click();
  await button(page, 'CMD 열기').click();
  await line(/>\s*$/).waitFor();
  await echo('SP-BEFORE');
  await open.click();
  await button(dialog, '시간 로그').click();
  assert.equal(await commands.isChecked(), false);
  assert.equal(await shortcuts.isChecked(), false);
  await commands.check();
  await shortcuts.check();
  await screenshot('start');
  await button(dialog, '기록 시작').click();
  await recording.waitFor();
  await echo('SP-FIRST');
  await echo('password=SP-OMIT');
  await input.focus();
  await page.keyboard.press('Control+c');
  const initialOutput = await stop();
  assert.match(initialOutput, /\] SP-FIRST\r\n/);
  assert.doesNotMatch(initialOutput, /SP-BEFORE|SP-OMIT|password|echo /i);
  const initialEvents = await inspectEvents(['command', 'interrupt']);
  await button(dialog, '취소').click();
  await echo('SP-PAUSED');
  await open.click();
  await button(dialog, '이어서 기록').click();
  await recording.waitFor();
  await echo('SP-RESUMED');
  const output = await stop();
  assert.ok(output.startsWith(initialOutput));
  assert.match(output, /\] SP-RESUMED\r\n/);
  assert.doesNotMatch(output, /SP-PAUSED|SP-BEFORE|SP-OMIT|password|echo |"type"/i);
  await screenshot('output');
  const types = ['command', 'interrupt', 'command'];
  const events = await inspectEvents(types);
  assert.ok(events.startsWith(initialEvents));
  await screenshot('events');
  await button(dialog, '출력 로그').click();
  assert.equal(await review.textContent(), output);
  await button(dialog, '취소').click();

  let warning = '';
  page.once('dialog', prompt => { warning = prompt.message(); return prompt.dismiss(); });
  await button(page, 'CMD 1 터미널 닫기').click();
  assert.match(warning, /시간 로그|세션 녹화/);
  await open.click();
  assert.equal(await review.textContent(), output);
  const conflict = path.join(root, 'existing.zip');
  fs.writeFileSync(conflict, 'preserve', { flag: 'wx' });
  await field.fill(conflict);
  await button(dialog, '저장').click();
  await dialog.getByRole('alert').waitFor();
  assert.equal(fs.readFileSync(conflict, 'utf8'), 'preserve');
  assert.equal(await review.textContent(), output);
  assert.equal(await inspectEvents(types), events);
  const destination = path.join(root, '세션 기록.zip');
  await field.fill(destination);
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.setViewportSize({ width: 360, height: 415 });
  await page.waitForFunction(() => document.documentElement.dataset.colorScheme === 'dark');
  await review.scrollIntoViewIfNeeded();
  await screenshot('events-narrow');
  assert.ok(await review.evaluate(el => el.scrollHeight <= el.clientHeight + 1 && el.scrollWidth <= el.clientWidth),
    'Three wrapped events should fit without a second scroll area.');
  assert.ok(await dialog.evaluate(el => {
    const footer = el.querySelector('footer');
    return el.scrollWidth <= el.clientWidth && footer.scrollWidth <= footer.clientWidth &&
      footer.getBoundingClientRect().bottom <= innerHeight;
  }));
  await page.setViewportSize(desktop);
  await button(dialog, '저장').click();
  await dialog.waitFor({ state: 'detached' });
  verifyArchive(destination, output, events);

  await open.click();
  await button(dialog, '시간 로그').click();
  await button(dialog, '기록 시작').waitFor();
  assert.equal(await review.count(), 0);
  assert.equal(await commands.isChecked(), false);
  assert.equal(await shortcuts.isChecked(), false);
  await button(dialog, '돌아가기').click();
  await button(active, '터미널 명령 기록').click();
  const history = role(page, 'dialog', '터미널 명령 기록');
  assert.equal(await role(history, 'checkbox', '명령 기록 사용').isChecked(), false);
  assert.equal(await role(history, 'list', '명령 기록 목록').getByRole('listitem').count(), 0);
  await button(history, '닫기').click();
  page.once('dialog', prompt => prompt.accept());
  await button(page, 'CMD 1 터미널 닫기').click();
  await role(page, 'tab', 'CMD 1').waitFor({ state: 'detached' });
  const state = await page.evaluate(() => JSON.stringify(localStorage));
  assert.doesNotMatch(state, /SP-FIRST|SP-OMIT|SP-PAUSED|SP-RESUMED|세션 기록\.zip/);
}

async function main() {
  assert.ok(root && /^[a-z]:[\\/]/i.test(root) && path.resolve(root) !== path.parse(root).root && process.env.STACKPORT_CDP_URL);
  const browser = await chromium.connectOverCDP(process.env.STACKPORT_CDP_URL);
  try {
    const page = browser.contexts().flatMap(context => context.pages())[0];
    page.setDefaultTimeout(15000);
    const errors = [];
    page.on('pageerror', error => errors.push(String(error)));
    await page.waitForFunction(() => typeof window.__TAURI_INTERNALS__?.invoke === 'function');
    const runtime = await page.evaluate(() => window.__TAURI_INTERNALS__.invoke('get_runtime_info'));
    const data = path.relative(root, runtime.data_directory);
    assert.ok(!path.isAbsolute(data) && data !== '..' && !data.startsWith('..' + path.sep));
    try { await verifyRecording(page); }
    catch (error) {
      await page.screenshot({ path: path.join(root, 'recording-failure.png') }).catch(() => {});
      throw error;
    }
    assert.deepEqual(errors, []);
    console.log('Opt-in event recording, sensitive exclusions, pause, ZIP separation, retry and cleanup passed.');
  } finally { await browser.close(); }
}

module.exports = { verifyArchive };
if (require.main === module) main().catch(error => { console.error(error); process.exitCode = 1; });
