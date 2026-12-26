// The final SSH tab in the isolated SFTP fixture has a fresh UTF-8 shell.
const assert = require('node:assert/strict');
const path = require('node:path');

module.exports = async function verifySshRecording({ page, streams, expectBytes, root }) {
  const { stream, chunks } = streams[2];
  const active = page.locator('.terminal-panel:visible');
  const rows = active.locator('.xterm-rows');
  const input = active.locator('.xterm-helper-textarea');
  const role = (scope, kind, name) => scope.getByRole(kind, { name, exact: true });
  const button = (scope, name) => role(scope, 'button', name);
  const dialog = role(page, 'dialog', '터미널 출력 저장');
  const review = dialog.locator('.terminal-log-review');
  const recording = button(active, '기록 중');
  async function stop() {
    await recording.click();
    await button(dialog, '기록 중지').click();
    await review.waitFor();
  }
  async function prompt(prefix) {
    stream.write('\r\n' + prefix);
    await rows.getByText(prefix.trimEnd(), { exact: true }).waitFor();
    await input.focus();
    chunks.length = 0;
  }
  async function enter(prefix, text, hidden = false) {
    await prompt(prefix);
    await page.keyboard.insertText(text);
    await expectBytes(2, Buffer.from(text));
    // Wait until the actual Enter arrives before echoing the line. A password
    // prompt only sends a newline. The fixture also reports its OSC 7 path.
    const echo = () => stream.write((hidden ? '' : text) + '\r\n');
    stream.prependOnceListener('data', echo);
    try {
      await page.keyboard.press('Enter');
      await expectBytes(2, Buffer.from(text + '\r'));
    } finally { stream.removeListener('data', echo); }
    if (!hidden) await rows.getByText(prefix + text, { exact: true }).waitFor();
  }

  await prompt('user@host:/initial$ ');
  await button(active, '출력 저장').click();
  await button(dialog, '시간 로그').click();
  await role(dialog, 'checkbox', '명령 제출 기록').check();
  await role(dialog, 'checkbox', 'Ctrl+C·Ctrl+L 기록').check();
  await button(dialog, '기록 시작').click();
  await recording.waitFor();
  await input.focus();
  await page.keyboard.press('Control+l');
  await expectBytes(2, Buffer.from([12]));
  await stop();
  assert.match(await review.textContent(), /Ctrl\+L/);
  await button(dialog, '출력 로그').click();
  await dialog.getByText('기록된 출력이 없습니다.', { exact: true }).waitFor();
  assert.equal(await button(dialog, '인쇄 미리보기').isEnabled(), false);
  await button(dialog, '취소').click();
  let warning = '';
  page.once('dialog', modal => { warning = modal.message(); return modal.dismiss(); });
  await page.getByRole('button', { name: /^SSH 3 .*터미널 닫기$/ }).click();
  assert.match(warning, /시간 로그/);
  await button(active, '출력 저장').click();
  await button(dialog, '이어서 기록').click();
  await recording.waitFor();
  await enter('user@host:/safe$ ', 'echo 한글테스트');
  await enter('user@host:/sensitive$ ', 'echo token=SP-SECRET');
  await enter('Password: ', 'SP-HIDDEN-REPLY', true);
  stream.write('\r\n\x1b[?1049h');
  await enter('user@host:/other$ ', 'echo alternate');
  stream.write('\x1b[?1049l\r\nSP-REMOTE-OUTPUT\r\n');
  await rows.getByText('SP-REMOTE-OUTPUT', { exact: true }).waitFor();
  await stop();
  const output = await review.textContent();
  assert.match(output, /\] SP-REMOTE-OUTPUT\r\n/);
  assert.doesNotMatch(output, /SP-SECRET|SP-HIDDEN-REPLY|echo|한글테스트|alternate|Password/);
  await button(dialog, '입력 이벤트').click();
  if (root) await dialog.screenshot({ path: path.join(root, 'ssh-recording.png') });
  await button(dialog, 'JSONL 원문').click();
  const events = (await review.textContent()).trim().split('\r\n').map(row => JSON.parse(row));
  assert.deepEqual(events.map(event => event.type), ['clear', 'command']);
  for (const event of events) assert.deepEqual(Object.keys(event).sort(), ['at', 'type']);
  page.once('dialog', modal => modal.accept());
  await button(dialog, '로그 지우기').click();
  if (!root) return button(dialog, '돌아가기').click();
  // A session with no printable output still has a useful, exportable timeline.
  await button(dialog, '돌아가기').click();
  await prompt('user@host:/events-only$ ');
  await button(active, '출력 저장').click();
  await button(dialog, '시간 로그').click();
  await role(dialog, 'checkbox', 'Ctrl+C·Ctrl+L 기록').check();
  await button(dialog, '기록 시작').click();
  await recording.waitFor();
  await input.focus();
  await page.keyboard.press('Control+l');
  await expectBytes(2, Buffer.from([12]));
  await stop();
  await button(dialog, 'JSONL 원문').click();
  const raw = await review.textContent();
  assert.equal(JSON.parse(raw).type, 'clear');
  const destination = path.join(root, '입력 이벤트.zip');
  await dialog.getByLabel('새 출력 파일 경로').fill(destination);
  await button(dialog, '저장').click();
  await dialog.waitFor({ state: 'detached' });
  require('./terminal-recording-smoke.cjs').verifyArchive(destination, '', raw);
};
