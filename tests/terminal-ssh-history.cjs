// The Windows-1252 DEV session is active. PROD uses the same SSH endpoint.
const assert = require('node:assert/strict');
const path = require('node:path');

module.exports = async function verifySshHistory({ page, streams, expectBytes, root }) {
  const { stream, chunks } = streams[1];
  const active = page.locator('.terminal-panel:visible');
  const rows = active.locator('.xterm-rows');
  const role = (scope, kind, name) => scope.getByRole(kind, { name, exact: true });
  const button = (scope, name) => role(scope, 'button', name);
  const history = role(page, 'dialog', '터미널 명령 기록');
  const enabled = role(history, 'checkbox', '명령 기록 사용');
  const list = role(history, 'list', '명령 기록 목록');
  const entries = list.getByRole('listitem');
  const search = role(history, 'searchbox', '명령 검색');
  const filter = role(history, 'combobox', '기록 필터');
  const insert = button(history, '터미널에 입력');
  const chooseTab = number => page.getByRole('tab', { name: new RegExp('^SSH ' + number + ' ') }).click();
  async function open() {
    await button(active, '터미널 명령 기록').click();
    await enabled.waitFor();
  }
  async function close() {
    await button(history, '닫기').click();
    await history.waitFor({ state: 'detached' });
  }

  let expected = Buffer.concat(chunks);
  async function received(bytes) {
    expected = Buffer.concat([expected, bytes]);
    await expectBytes(1, expected);
  }
  const prompt = 'user@server:~$ ';
  async function submit(text, { bytes = Buffer.from(text), hidden = false } = {}) {
    const prefix = hidden ? 'Password: ' : prompt;
    stream.write('\r\n' + prefix);
    await rows.getByText(prefix.trimEnd(), { exact: true }).waitFor();
    await active.locator('.xterm-helper-textarea').focus();
    await page.keyboard.insertText(text);
    await received(bytes);
    if (!hidden) {
      stream.write(bytes);
      await rows.getByText(prefix + text, { exact: true }).waitFor();
    }
    // Echo Enter before the fixture's regular data handler prints its OSC 7 report.
    const newline = () => stream.write('\r\n');
    stream.prependOnceListener('data', newline);
    try {
      await page.keyboard.press('Enter');
      await received(Buffer.from('\r'));
    } finally {
      stream.removeListener('data', newline);
    }
  }

  const command = 'echo café €';
  const western = Buffer.from('echo caf\xe9 \x80', 'latin1');
  await submit('echo recording-off');
  await open();
  assert.equal(await enabled.isChecked(), false);
  await enabled.check();
  assert.equal(await entries.count(), 0);
  await close();

  // A line printed by the server without a keypress and an unechoed reply must both be ignored.
  stream.write(prompt + 'echo server-only\r\n');
  await submit('unseen-339', { hidden: true });
  await submit(command, { bytes: western });
  await submit('echo password=sample-427');
  stream.write(prompt);
  await rows.getByText(prompt.trimEnd(), { exact: true }).waitFor();
  await open();
  const reusable = button(list, command);
  const masked = button(list, '가려진 명령');
  if (root) await history.screenshot({ path: path.join(root, 'ssh-terminal-history.png') });
  assert.equal(await reusable.count(), 1, 'The ordinary accented command should remain reusable. Masked count: ' + await masked.count());
  await masked.waitFor();
  assert.equal(await entries.count(), 2);
  assert.doesNotMatch(await history.innerHTML(), /recording-off|server-only|unseen-339|sample-427/);
  await search.fill('CAFÉ');
  assert.equal(await entries.count(), 1);
  await reusable.waitFor();
  await search.fill('');
  await filter.selectOption('masked');
  assert.equal(await entries.count(), 1);
  await masked.click();
  assert.ok(await insert.isDisabled());
  await close();

  await chooseTab(1);
  await open();
  assert.equal(await enabled.isChecked(), false);
  assert.equal(await entries.count(), 0);
  await enabled.check();
  await close();

  // Record an ordinary command on the separate PROD profile. Both a cancel and
  // an approval must leave the original SSH stream intact up to the chosen point.
  const prod = streams[0];
  const initialCount = prod.chunks.length;
  const previous = Buffer.concat(prod.chunks);
  const line = Buffer.from('echo PROD_HISTORY');
  const submitted = Buffer.concat([previous, line, Buffer.from('\r')]);
  prod.stream.write('\r\nuser@prod:~$ ');
  await rows.getByText('user@prod:~$', { exact: true }).waitFor();
  await active.locator('.xterm-helper-textarea').focus();
  await page.keyboard.insertText(line.toString());
  await expectBytes(0, Buffer.concat([previous, line]));
  prod.stream.write(line);
  await rows.getByText('user@prod:~$ echo PROD_HISTORY', { exact: true }).waitFor();
  prod.stream.prependOnceListener('data', () => prod.stream.write('\r\n'));
  await page.keyboard.press('Enter');
  await expectBytes(0, submitted);
  await rows.getByText('SFTP_FOLLOW_PATH_REPORTED', { exact: true }).first().waitFor();
  prod.stream.write('\r\nuser@prod:~$ ');
  await rows.getByText('user@prod:~$', { exact: true }).waitFor();
  const confirmation = role(page, 'dialog', '터미널 붙여넣기 확인');
  for (const action of ['취소', 'prompt-change', '붙여넣기']) {
    await open();
    await button(list, line.toString()).click();
    await history.getByText('PROD', { exact: true }).waitFor();
    assert.equal(await entries.count(), 1);
    await insert.click();
    await confirmation.getByText('PROD', { exact: true }).waitFor();
    await expectBytes(0, submitted);
    if (action === 'prompt-change') {
      prod.stream.write('\r\nPassword: ');
      await rows.getByText('Password:', { exact: true }).waitFor();
    }
    await button(confirmation, action === '취소' ? action : '붙여넣기').click();
    await confirmation.waitFor({ state: 'detached' });
    await expectBytes(0, action === '붙여넣기' ? Buffer.concat([submitted, line]) : submitted);
    if (action === 'prompt-change') {
      await active.getByRole('alert').filter({ hasText: /빈 셸 프롬프트/ }).waitFor();
      prod.stream.write('\r\nuser@prod:/tmp$ ');
      await rows.getByText('user@prod:/tmp$', { exact: true }).waitFor();
    }
  }
  await open();
  await enabled.uncheck();
  await close();
  await expectBytes(0, Buffer.concat([submitted, line]));
  prod.chunks.length = initialCount;
  await chooseTab(2);
  stream.write('echo existing');
  await rows.getByText(prompt + 'echo existing', { exact: true }).waitFor();
  await open();
  assert.ok(await enabled.isChecked());
  await filter.selectOption('reusable');
  assert.equal(await entries.count(), 1);
  await reusable.click();
  await insert.click();
  await history.getByRole('alert').filter({ hasText: /빈 프롬프트/ }).waitFor();
  await expectBytes(1, expected);
  stream.write('\r\nuser@server:/tmp$ ');
  await rows.getByText('user@server:/tmp$', { exact: true }).waitFor();
  await insert.click();
  await history.waitFor({ state: 'detached' });
  await received(western);

  await open();
  await filter.selectOption('session');
  assert.equal(await entries.count(), 2);
  await button(history, '기록 비우기').click();
  await button(role(page, 'alertdialog', '기록 비우기'), '비우기').click();
  await entries.first().waitFor({ state: 'detached' });
  await enabled.uncheck();
  await close();
  await expectBytes(1, expected); // No delayed Enter, duplicate insertion or other input.
};
