// Invoked by the isolated localhost SSH/SFTP fixture in sftp-smoke.cjs.
const assert = require('node:assert/strict');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');

const role = (scope, kind, name) => scope.getByRole(kind, { name, exact: true });
const button = (scope, name) => role(scope, 'button', name);

async function verifySshTerminalSettings(page, command, profile, server, password) {
  const root = process.env.STACKPORT_TEST_ROOT;
  const streams = [];
  server.stats.onLinkedShell = stream => {
    const chunks = [];
    stream.on('data', data => chunks.push(data));
    streams.push({ stream, chunks });
  };
  const login = role(page, 'dialog', 'SSH 연결');
  const settings = role(page, 'dialog', 'SSH 세션 설정');
  const picker = name => role(settings, 'combobox', name);
  const active = page.locator('.terminal-panel:visible');
  const rows = active.locator('.xterm-rows');
  const input = active.locator('.xterm-helper-textarea');
  const remote = role(page, 'region', '원격 파일');
  const openSettings = () => button(login, '세션 설정').click();
  const save = async () => {
    await button(settings, '저장').click();
    await settings.waitFor({ state: 'detached' });
  };
  const open = async name => {
    await button(page, 'SSH ' + name + ' 연결').click();
    await login.waitFor();
  };
  const connect = async prod => {
    await button(login, '지문 확인').click();
    if (prod) await login.getByLabel('운영 환경 확인: PROD 입력').fill('PROD');
    await login.getByLabel('SSH 암호', { exact: true }).fill(password);
    await button(login, '연결').click();
    await login.waitFor({ state: 'detached' });
    await rows.getByText('SFTP_FOLLOW_SHELL_READY', { exact: true }).waitFor();
    await remote.getByText('대시보드.txt', { exact: true }).waitFor();
  };
  const checkTerminal = async (font, background, label) => {
    await page.waitForFunction(([font, background]) => {
      const rows = document.querySelector('.terminal-panel:not([hidden]) .xterm-rows');
      return rows && getComputedStyle(rows).fontSize === font &&
        getComputedStyle(rows.closest('.terminal-card')).backgroundColor === background;
    }, [font, background]);
    await active.getByText(label + ' · 세션 설정', { exact: true }).waitFor();
  };
  const expectBytes = async (index, expected) => {
    const chunks = streams[index].chunks;
    for (let i = 0; i < 100 && Buffer.concat(chunks).length < expected.length; i++) await delay(25);
    assert.deepEqual(Buffer.concat(chunks), expected);
  };
  const send = async (index, text, expected) => {
    streams[index].chunks.length = 0;
    await input.focus();
    await page.keyboard.insertText(text);
    await expectBytes(index, expected);
  };
  const pasteDialog = role(page, 'dialog', '터미널 붙여넣기 확인');
  const sample = 'demo-only-427';
  const paste = async text => {
    await input.focus();
    await input.evaluate((element, value) => {
      const clipboardData = new DataTransfer();
      clipboardData.setData('text/plain', value);
      element.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData }));
    }, text);
  };
  const reviewPaste = async (index, text) => {
    await paste(text);
    await pasteDialog.waitFor();
    assert.equal(streams[index].chunks.length, 0, 'Input reached SSH before confirmation.');
    if (text.includes('\n')) await pasteDialog.getByText(/여러 줄/).waitFor();
    if (text.includes(sample)) {
      await pasteDialog.getByText(/비밀값/).waitFor();
      const exposed = await page.evaluate(value => document.body.innerHTML.includes(value) ||
        [...document.querySelectorAll('input, textarea')].some(el => el.value.includes(value)), sample);
      assert.equal(exposed, false, 'The password value appeared in the DOM.');
    }
  };
  const decidePaste = async action => {
    await button(pasteDialog, action).click();
    await pasteDialog.waitFor({ state: 'detached' });
  };
  const chooseTab = async number => {
    await page.getByRole('tab', { name: new RegExp('^SSH ' + number + ' ') }).click();
  };
  const close = async number => {
    page.once('dialog', dialog => dialog.accept());
    const tab = page.getByRole('tab', { name: new RegExp('^SSH ' + number + ' ') });
    await page.getByRole('button', { name: new RegExp('^SSH ' + number + ' .*터미널 닫기$') }).click();
    await tab.waitFor({ state: 'detached' });
  };
  const second = '같은 서버 다른 설정';
  const projectId = profile.project_id;
  const secondProfile = await command('create_ssh_profile', { projectId, input: {
    name: second, host: profile.host, port: profile.port, username: profile.username, environment: 'DEV',
  } });
  await command('write_workspace_group', { projectId, write: { kind: 'create', name: '입력 대상 서버' } });
  const [group] = await command('list_workspace_groups', { projectId });
  for (const item of [profile, secondProfile]) {
    await command('change_workspace_group_memberships', { projectId, target: { kind: 'ssh', profile_id: item.id },
      addTo: [group.id], removeFrom: [], sessionId: null });
  }
  await page.reload();
  await page.emulateMedia({ colorScheme: 'light' });
  await page.setViewportSize({ width: 1190, height: 790 });
  await open(profile.name);
  await openSettings();
  await picker('글자 크기').selectOption('17');
  await picker('색상표').selectOption('midnight');
  await picker('인코딩').selectOption('windows-949');
  await role(settings, 'spinbutton', '스크롤백 줄 수').fill('4000');
  if (root) await settings.screenshot({ path: path.join(root, 'ssh-session-settings.png') });
  await page.setViewportSize({ width: 365, height: 410 });
  await picker('인코딩').scrollIntoViewIfNeeded();
  assert.ok(await settings.evaluate(el => {
    const options = el.querySelector('.ssh-terminal-options');
    const footer = el.querySelector('.ssh-terminal-footer');
    return options.scrollTop > 0 && options.scrollWidth <= options.clientWidth &&
      el.scrollWidth <= el.clientWidth && footer.getBoundingClientRect().bottom <= el.getBoundingClientRect().bottom;
  }), 'The settings panel scrolls and its footer remains reachable in a small window.');
  if (root) await settings.screenshot({ path: path.join(root, 'ssh-session-compact.png') });
  await page.setViewportSize({ width: 1190, height: 790 });
  await save();
  await login.getByText('터미널 인코딩 · Windows-949').waitFor();
  await login.getByLabel('파일 탐색 함께 열기').uncheck();
  await login.getByText(/Windows OpenSSH에서는 UTF-8/).waitFor();
  await login.getByLabel('파일 탐색 함께 열기').check();
  await openSettings();
  await button(settings, '기본값 사용').click();
  assert.equal(await picker('인코딩').inputValue(), '');
  await button(settings, '취소').click();
  await page.reload();
  await open(profile.name);
  await login.getByText('터미널 인코딩 · Windows-949').waitFor();
  await connect(true);
  await checkTerminal('17px', 'rgb(18, 27, 42)', 'Windows-949');
  const korean = Buffer.from([0xc7, 0xd1, 0xb1, 0xdb, 0x81, 0x41]);
  const outputDialog = role(page, 'dialog', '터미널 출력 저장');
  await button(active, '출력 저장').click();
  await button(outputDialog, '시간 로그').click();
  await button(outputDialog, '기록 시작').click();
  await button(active, '기록 중').waitFor();
  streams[0].stream.write('-----BEGIN PRIVATE KEY-----\r\n');
  await rows.getByText('-----BEGIN PRIVATE KEY-----', { exact: true }).waitFor();
  await button(active, '기록 중').click();
  await button(outputDialog, '기록 중지').click();
  streams[0].stream.write('-----END PRIVATE KEY-----\r\n');
  await rows.getByText('-----END PRIVATE KEY-----', { exact: true }).waitFor();
  await button(outputDialog, '로그 초기화').click();
  await button(outputDialog, '기록 시작').click();
  await button(active, '기록 중').waitFor();
  streams[0].stream.write('\x1b[5n');
  await expectBytes(0, Buffer.from('\x1b[0n'));
  streams[0].chunks.length = 0;
  streams[0].stream.write(korean.subarray(0, 3));
  await rows.getByText('한', { exact: true }).waitFor();
  streams[0].stream.write(Buffer.concat([korean.subarray(3), Buffer.from('\r\n')]));
  await rows.getByText('한글갂', { exact: true }).waitFor();
  streams[0].stream.write('password=SP-PRIVATE\r\n\x1b[?1049hSP-SCREEN\r\n\x1b[?1049lSP-REMOTE-DONE\r\n');
  await rows.getByText('SP-REMOTE-DONE', { exact: true }).waitFor();
  await button(active, '기록 중').click();
  await button(outputDialog, '기록 중지').click();
  const remoteLog = await outputDialog.locator('.terminal-log-review').textContent();
  assert.match(remoteLog, /Z\] 한글갂\r?\n/);
  assert.match(remoteLog, /Z\] SP-REMOTE-DONE\r?\n/);
  assert.doesNotMatch(remoteLog, /SP-PRIVATE|SP-SCREEN|SFTP_FOLLOW_SHELL_READY/);
  page.once('dialog', prompt => prompt.accept());
  await button(outputDialog, '로그 지우기').click();
  await button(outputDialog, '돌아가기').click();
  await send(0, '한글갂', korean);
  streams[0].chunks.length = 0;
  await reviewPaste(0, '한글갂');
  const destination = await pasteDialog.innerText();
  assert.match(destination, /PROD/);
  assert.ok(destination.includes(profile.username + '@' + profile.host + ':' + profile.port));
  await decidePaste('취소');
  assert.equal(streams[0].chunks.length, 0);
  await reviewPaste(0, 'password=' + sample + '\r\n한글갂');
  if (root) await pasteDialog.screenshot({ path: path.join(root, 'terminal-paste-prod.png') });
  await decidePaste('취소');
  await reviewPaste(0, '한글갂');
  await decidePaste('붙여넣기');
  await expectBytes(0, korean);
  await require('./terminal-ssh-snippets.cjs')({ page, command, streams, korean, expectBytes, pasteDialog, decidePaste });
  const tools = role(page, 'group', '파일 탐색 작업');
  await button(tools, '파일 비교').waitFor();
  await button(remote, '새 폴더').waitFor();
  await button(remote, '폴더 검사').waitFor();
  assert.ok(await tools.evaluate(el => {
    const bounds = el.getBoundingClientRect();
    return bounds.height < 45 && [...el.querySelectorAll('button')].every(button => {
      const { left, right } = button.getBoundingClientRect();
      return left >= bounds.left - 1 && right <= bounds.right + 1 && button.title;
    });
  }), 'Keep all file actions on one labeled row in the SSH split.');
  assert.ok(await remote.locator('.panel-heading').evaluate(el => {
    const title = el.querySelector('strong');
    return title.getClientRects().length === 1 && el.scrollWidth <= el.clientWidth;
  }), 'The remote title and actions must fit without splitting a word.');
  if (root) await page.screenshot({ path: path.join(root, 'ssh-profile-files.png') });
  await open(second);
  await openSettings();
  assert.equal(await picker('글자 크기').inputValue(), '');
  assert.equal(await picker('인코딩').inputValue(), '');
  await picker('인코딩').selectOption('windows-1252');
  await save();
  await connect(false);
  await checkTerminal('14px', 'rgb(252, 254, 252)', 'Windows-1252');
  const western = Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x20, 0x80]);
  streams[1].stream.write(Buffer.concat([western, Buffer.from('\r\n')]));
  await rows.getByText('café €', { exact: true }).waitFor();
  await send(1, 'café €', western);
  streams[1].chunks.length = 0;
  await input.focus();
  await page.keyboard.insertText('DO_NOT_SEND한글');
  await active.getByRole('alert').filter({ hasText: /표현할 수 없는 문자/ }).waitFor();
  assert.equal(streams[1].chunks.length, 0);
  await reviewPaste(1, 'password=' + sample);
  await decidePaste('취소');
  await reviewPaste(1, 'sample first line\r\n한글');
  await decidePaste('붙여넣기');
  await active.getByRole('alert').filter({ hasText: /표현할 수 없는 문자/ }).waitFor();
  assert.equal(streams[1].chunks.length, 0);
  // Keep the captured stream intact so the next successful write also detects any delayed prefix.
  await paste('café €');
  await expectBytes(1, western);
  assert.equal(await pasteDialog.count(), 0);
  await require('./terminal-ssh-input.cjs')({ page, streams, expectBytes, root });
  await require('./terminal-ssh-history.cjs')({ page, streams, expectBytes, root });
  await require('./terminal-ssh-broadcast.cjs')({ page, streams, expectBytes, root });
  await require('./terminal-ssh-batch.cjs')({ page, streams, server, root, command });
  assert.deepEqual(Buffer.concat(streams[0].chunks), korean);
  await button(active, '터미널 화면 설정').click();
  const global = role(page, 'dialog', '화면 설정');
  await role(global, 'spinbutton', '글자 크기').fill('16');
  await role(global, 'combobox', '색상표').selectOption('contrast');
  await button(global, '닫기').click();
  await checkTerminal('16px', 'rgb(0, 0, 0)', 'Windows-1252');
  await chooseTab(1);
  await checkTerminal('17px', 'rgb(18, 27, 42)', 'Windows-949');
  await button(active, profile.name + ' SSH 세션 설정').click();
  await button(settings, '기본값 사용').click();
  await save();
  await checkTerminal('16px', 'rgb(0, 0, 0)', 'Windows-949');
  await rows.getByText('한글갂', { exact: true }).waitFor();
  await send(0, '한글갂', korean);
  await require('./terminal-ssh-macros.cjs')({ page, streams, root, expectBytes, command });
  await close(2);
  await close(1);
  await open(profile.name);
  await connect(true);
  await checkTerminal('16px', 'rgb(0, 0, 0)', 'UTF-8');
  await require('./terminal-ssh-recording.cjs')({ page, streams, expectBytes, root });
  await send(2, '한글갂', Buffer.from('한글갂'));
  await close(3);
}

module.exports = { verifySshTerminalSettings };
