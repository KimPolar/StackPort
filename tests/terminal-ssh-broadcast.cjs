// Exercise two profiles for the same fixture endpoint, without opening new SSH sessions.
const assert = require('node:assert/strict');
const path = require('node:path');

module.exports = async function verifySshBroadcast({ page, streams, expectBytes, root }) {
  const labels = ['SSH 1 · 운영 파일 서버', 'SSH 2 · 같은 서버 다른 설정'];
  const role = (scope, kind, name) => scope.getByRole(kind, { name, exact: true });
  const dialog = role(page, 'dialog', '터미널 동시 입력');
  const button = name => role(dialog, 'button', name);
  const list = role(dialog, 'list', '입력 대상 목록');
  const targets = labels.map(name => role(list, 'checkbox', name));
  const rows = labels.map(name => list.getByRole('listitem').filter({ hasText: name }));
  const text = role(dialog, 'textbox', '동시 입력 내용');
  const enter = role(dialog, 'checkbox', 'Enter 함께 보내기');
  const confirm = role(dialog, 'textbox', '확인 문구');
  const send = button('전송');
  const screen = page.locator('.terminal-panel:visible .xterm-rows');
  const original = streams.map(({ chunks }) => chunks.length);
  const expected = streams.map(({ chunks }) => Buffer.concat(chunks));
  const checkBytes = () => Promise.all(expected.map((bytes, i) => expectBytes(i, bytes)));
  const capture = name => root && dialog.screenshot({ path: path.join(root, 'ssh-broadcast-' + name + '.png') });

  async function prompts(directory) {
    const prompt = 'user@host:' + directory + '$ ';
    for (const { stream } of streams) stream.write('\r\n' + prompt);
    // A hidden xterm can defer painting. Visit both and leave DEV active.
    for (const number of [1, 2]) {
      await page.getByRole('tab', { name: new RegExp('^SSH ' + number + ' ') }).click();
      await screen.getByText(prompt.trimEnd(), { exact: true }).waitFor();
    }
  }
  async function open() {
    await role(page, 'button', '터미널 동시 입력').click();
    for (const target of targets) assert.equal(await target.isChecked(), false);
    assert.equal(await enter.isChecked(), false);
    await role(dialog, 'combobox', '가상 그룹 선택').selectOption({ label: '입력 대상 서버' });
    for (const target of targets) assert.ok(await target.isChecked());
  }
  async function close() {
    await button('닫기').click();
    await dialog.waitFor({ state: 'detached' });
    await checkBytes();
  }
  async function review(command, submit = false) {
    await text.fill(command);
    if (submit) await enter.check();
    await button('전송 검토').click();
    assert.equal(await dialog.getByLabel('전송할 내용', { exact: true }).textContent(), command);
    assert.equal(await list.getByRole('listitem').count(), 2);
    for (const [i, environment] of ['PROD', 'DEV'].entries()) {
      await rows[i].getByText(environment, { exact: true }).waitFor();
      await rows[i].getByText(/^stackport@127\.0\.0\.1:\d+$/).waitFor();
    }
    assert.equal(await confirm.inputValue(), '');
    assert.ok(await send.isDisabled());
    await confirm.fill('PROD');
    assert.ok(await send.isEnabled());
    await checkBytes();
  }
  async function transmit(statuses, additions) {
    await send.click();
    await button('새 입력').waitFor();
    for (const [i, status] of statuses.entries()) {
      await rows[i].getByText(status, { exact: true }).waitFor();
      if (additions[i]) expected[i] = Buffer.concat([expected[i], additions[i]]);
    }
    await checkBytes();
  }

  try {
    await prompts('~');
    await open();
    await targets[0].uncheck();
    assert.equal(await targets[0].isChecked(), false);
    assert.ok(await targets[1].isChecked());
    await targets[0].check();
    await review('echo cancelled');
    await confirm.fill('prod');
    assert.ok(await send.isDisabled());
    await confirm.fill('PROD');
    await button('수정').click();
    assert.equal(await text.inputValue(), 'echo cancelled');
    await review('echo edited');
    await close();

    // The second target becomes unsafe after review. Preflight must protect the first too.
    await open();
    await review('echo blocked', true);
    streams[1].stream.write('\r\nPassword for demo: ');
    await screen.getByText('Password for demo:', { exact: true }).waitFor();
    await transmit(['건너뜀', '건너뜀'], []);
    await close();

    for (const submit of [false, true]) {
      await prompts(submit ? '/work' : '/tmp');
      await open();
      const command = submit ? 'echo submitted' : 'echo preview';
      await review(command, submit);
      if (submit) await capture('prod');
      const bytes = Buffer.from(command + (submit ? '\r' : ''));
      await transmit(['전송됨', '전송됨'], [bytes, bytes]);
      await close();
    }

    await prompts('/home');
    await open();
    await review('echo 한글');
    const korean = Buffer.concat([Buffer.from('echo '), Buffer.from([0xc7, 0xd1, 0xb1, 0xdb])]);
    await transmit(['전송됨', '실패'], [korean]);
    await capture('mixed');
    await button('새 입력').click();
    assert.equal(await text.inputValue(), '');
    assert.equal(await enter.isChecked(), false);
    await close(); // No retry on either stream and no partial ASCII prefix on Windows-1252.
  } finally {
    streams.forEach(({ chunks }, i) => { chunks.length = original[i]; });
  }
};
