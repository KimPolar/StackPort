// Invoked by STACKPORT_SSH_RECONNECT_ONLY=1 in sftp-smoke.cjs on loopback.
const assert = require('node:assert/strict');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');

const role = (scope, kind, name) => scope.getByRole(kind, { name, exact: true });
const button = (scope, name) => role(scope, 'button', name);

module.exports = async function verifyReconnect({ page, command, profile, server, password, root, replaceHost }) {
  const { host, port, username } = profile;
  assert.equal(host, '127.0.0.1');
  assert.equal(port, server.port);
  const input = { name: '재연결 검증', host, port, username, environment: 'DEV' };
  const development = await command('create_ssh_profile', { projectId: profile.project_id, input });
  await page.reload();
  const dialog = role(page, 'dialog', 'SSH 연결');
  const optIn = role(dialog, 'checkbox', '연결이 끊기면 자동 재연결');
  const secret = dialog.getByLabel('SSH 암호', { exact: true });
  const tabs = role(page, 'tablist', '터미널 목록');
  const active = page.locator('.terminal-panel:visible');
  const rows = active.locator('.xterm-rows');
  const listing = role(page, 'region', '원격 파일').getByText('대시보드.txt', { exact: true });
  const manual = button(active, 'SSH 다시 연결');
  const stop = button(active, '자동 재연결 중지');
  const shells = [];
  const marker = n => 'FIXTURE_SHELL_' + n;
  const count = () => [server.stats.passwords, server.stats.ptys.length, server.stats.subsystem];

  server.stats.onLinkedShell = (stream, client) => {
    const received = [];
    stream.on('data', data => received.push(data));
    shells.push({ stream, client, received, greeting: marker(shells.length + 1) });
    stream.write(shells.at(-1).greeting + '\r\n');
  };

  async function ready(before, paused = false) {
    const [passwords, ptys, channels] = before;
    await rows.getByText(marker(ptys + 1), { exact: true }).waitFor({ timeout: 16000 });
    if (paused) {
      const reopen = button(page, 'SSH 세션의 SFTP 다시 열기');
      await reopen.waitFor();
      assert.deepEqual(count(), [passwords + 1, ptys + 1, channels], 'A manually detached SFTP stays closed after SSH recovery.');
      assert.equal(await listing.count(), 0);
      await reopen.click();
    }
    await listing.waitFor();
    await page.getByLabel('SFTP 연결 대상').getByText('SSH 터미널과 공유', { exact: true }).waitFor();
    assert.deepEqual(count(), [passwords + 1, ptys + 1, channels + 1], 'Use one fresh transport for both panels.');
    const selected = tabs.getByRole('tab', { selected: true });
    const name = await selected.getAttribute('aria-label');
    const id = await active.getAttribute('id');
    assert.match(name, /^SSH \d+ /);
    assert.equal(await selected.getAttribute('aria-controls'), id);
    const current = shells.at(-1);
    assert.ok(server.clients.has(current.client));
    return { ...current, name, id };
  }

  async function open(enable) {
    const before = count();
    await button(page, 'SSH ' + input.name + ' 연결').click();
    assert.ok(await dialog.getByLabel('파일 탐색 함께 열기').isChecked());
    await button(dialog, '지문 확인').click();
    await optIn.waitFor();
    assert.equal(await optIn.isChecked(), false, 'Each login needs fresh consent, even for the same profile.');
    if (enable) await optIn.check();
    if (shells.length === 1) {
      const attempts = role(dialog, 'combobox', '자동 재연결 최대 횟수');
      assert.equal(await attempts.inputValue(), '3');
      await dialog.screenshot({ path: path.join(root, 'ssh-reconnect-login.png') });
      await page.emulateMedia({ colorScheme: 'dark' });
      await page.setViewportSize({ width: 350, height: 400 });
      await attempts.scrollIntoViewIfNeeded();
      await page.waitForFunction(() => document.documentElement.dataset.colorScheme === 'dark');
      await dialog.screenshot({ path: path.join(root, 'ssh-reconnect-small.png') });
      assert.ok(await dialog.evaluate(el => {
        const body = el.querySelector('.ssh-connection-body');
        const footer = el.querySelector('.ssh-connection-actions');
        return [el, body, footer].every(block => block.scrollWidth <= block.clientWidth + 1)
          && body.clientHeight > 0 && footer.getBoundingClientRect().bottom <= innerHeight
          && el.querySelector('h2').getBoundingClientRect().top >= 0;
      }), 'Keep connection fields, title and actions accessible with a small viewport.');
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.emulateMedia({ colorScheme: 'light' });
    }
    await secret.fill(password);
    await button(dialog, '연결').click();
    await dialog.waitFor({ state: 'detached' });
    return ready(before);
  }

  // A TCP reset without SSH DISCONNECT or channel EOF differs from an ordinary logout.
  function drop(session) {
    const before = count();
    assert.ok(server.clients.has(session.client));
    session.client._sock.destroy();
    return before;
  }

  async function verifyQuiet(expected, ms = 1500) {
    await delay(ms);
    assert.deepEqual(count(), expected, 'No extra credential, shell, or SFTP request is allowed.');
    assert.equal(server.clients.size, 0);
    assert.equal(await stop.count(), 0);
  }

  async function close(...sessions) {
    for (const session of sessions) {
      page.once('dialog', prompt => prompt.accept());
      await button(tabs, session.name + ' 터미널 닫기').click();
      await role(tabs, 'tab', session.name).waitFor({ state: 'detached' });
    }
  }

  try {
    await assert.rejects(command('open_saved_native_ssh_terminal', {
      profile, authentication: { kind: 'password', password }, confirmation: 'PROD',
      rows: 24, cols: 80, withFiles: true, reconnectAttempts: 3,
    }), /운영 환경/);
    assert.deepEqual(count(), [0, 0, 0], 'Production policy must be enforced before authentication.');
    const initial = await open(false);
    const noOptIn = drop(initial);
    await manual.waitFor();
    await verifyQuiet(noOptIn);
    await manual.click();
    await button(dialog, '지문 확인').click();
    assert.equal(await secret.inputValue(), '');
    assert.equal(await optIn.isChecked(), false);
    await button(dialog, '닫기').click();
    await dialog.waitFor({ state: 'detached' });
    await close(initial);

    const original = await open(true);
    const commandText = 'ONCE_BEFORE_DISCONNECT';
    await active.locator('.xterm-helper-textarea').focus();
    await page.keyboard.insertText(commandText);
    await page.keyboard.press('Enter');
    await rows.getByText('SFTP_FOLLOW_PATH_REPORTED', { exact: true }).waitFor();
    assert.ok(Buffer.concat(original.received).includes(commandText + '\r'));

    // Take the actual TCP listener offline for the first try, then restore the
    // same host key and port during backoff. No credentials went to a failed TCP attempt.
    const before = drop(original);
    await server.close();
    await active.getByText(/TCP 연결 실패/).first().waitFor({ timeout: 18000 });
    assert.deepEqual(count(), before);
    await server.reopen();
    const recovered = await ready(before);
    assert.notEqual(recovered.id, original.id);
    assert.notEqual(recovered.name, original.name);
    assert.equal(await tabs.getByRole('tab').count(), 2);
    await role(tabs, 'tab', original.name).click();
    await rows.getByText(original.greeting, { exact: true }).waitFor();
    await active.getByText(/재연결 완료/).first().waitFor();
    assert.match(await active.innerText(), /TCP 연결 실패/);
    assert.equal(await manual.count(), 0);
    await page.setViewportSize({ width: 1220, height: 720 });
    await page.setViewportSize({ width: 1440, height: 900 });
    await active.screenshot({ path: path.join(root, 'ssh-reconnect-success.png') });
    assert.equal(await active.locator('.terminal-error').count(), 0, 'Do not resize an exited remote PTY.');
    await role(tabs, 'tab', recovered.name).click();
    await listing.waitFor();
    assert.equal(Buffer.concat(recovered.received).length, 0, 'Previous input must not be replayed.');

    // The failed TCP attempt and first recovery consumed two of the three tries.
    const last = await ready(drop(recovered));
    assert.notEqual(last.id, recovered.id);
    assert.notEqual(last.name, recovered.name);
    const exhausted = drop(last);
    await manual.waitFor();
    await verifyQuiet(exhausted);
    await close(last, recovered, original);

    const cancelled = await open(true);
    const stopped = drop(cancelled);
    await stop.click({ timeout: 5000 });
    await manual.waitFor();
    await verifyQuiet(stopped);
    await close(cancelled);

    const disabled = await open(true);
    const turnOff = button(active, '자동 재연결 끄기');
    await turnOff.click();
    await turnOff.waitFor({ state: 'detached' });
    const disarmed = drop(disabled);
    await manual.waitFor();
    await verifyQuiet(disarmed);
    await close(disabled);

    const closing = await open(true);
    const cancelledByClose = drop(closing);
    await stop.waitFor();
    await close(closing);
    await verifyQuiet(cancelledByClose);
    assert.equal(await tabs.getByRole('tab').count(), 0, 'Closing a waiting tab must not leave a replacement.');

    const paused = await open(true);
    await button(page, 'SFTP 연결 끊기').click();
    await button(page, 'SSH 세션의 SFTP 다시 열기').waitFor();
    const resumed = await ready(drop(paused), true);
    assert.notEqual(resumed.id, paused.id);
    await close(resumed, paused);

    // The active tab belongs to the same endpoint. Recovery must match the
    // original tab ID, leaving the foreground shell and file pane alone.
    const background = await open(true);
    const foreground = await open(false);
    const backgroundCounts = drop(background);
    await tabs.getByRole('tab').nth(2).waitFor({ timeout: 12000 });
    assert.equal(await active.getAttribute('id'), foreground.id);
    await rows.getByText(foreground.greeting, { exact: true }).waitFor();
    await listing.waitFor();
    const names = await tabs.getByRole('tab').evaluateAll(items => items.map(item => item.getAttribute('aria-label')));
    const freshName = names.find(name => name !== background.name && name !== foreground.name);
    assert.ok(freshName);
    await role(tabs, 'tab', freshName).click();
    const replacement = await ready(backgroundCounts);
    assert.equal(replacement.name, freshName);
    await close(replacement, foreground, background);

    const normal = await open(true);
    const logout = count();
    normal.stream.exit(0);
    normal.stream.end();
    await active.getByText(/종료 코드: 0/).waitFor();
    await verifyQuiet(logout);
    await close(normal);

    const orderly = await open(true);
    const disconnected = count();
    orderly.client.end();
    await active.locator('.terminal-exit').waitFor();
    await verifyQuiet(disconnected);
    await close(orderly);

    const denied = await open(true);
    server.stats.rejectNextPassword = true;
    const [attempts, ptys, channels] = drop(denied);
    await manual.waitFor();
    assert.match(await active.innerText(), /인증/);
    assert.ok(!(await active.innerText()).includes(password));
    await verifyQuiet([attempts + 1, ptys, channels], 2500);
    await close(denied);

    const pinned = await open(true);
    const beforeReplacement = drop(pinned);
    await server.close();
    const otherServer = await replaceHost();
    try {
      await manual.waitFor();
      assert.match(await active.innerText(), /호스트 키/);
      await verifyQuiet(beforeReplacement);
      assert.deepEqual([otherServer.stats.passwords, otherServer.stats.signatures, otherServer.stats.subsystem],
        [0, 0, 0], 'Never send a credential or open files after a host key change.');
      await close(pinned);
    } finally {
      await otherServer.close();
      await server.reopen();
    }

    const stale = await open(true);
    await command('update_ssh_profile', {
      id: development.id, revision: development.revision, input: { ...input, name: '변경된 연결' },
    });
    const revised = drop(stale);
    await manual.waitFor();
    await verifyQuiet(revised);
    await close(stale);
    assert.ok(shells.slice(2).every(({ received }) => !Buffer.concat(received).includes(commandText)));
  } finally {
    delete server.stats.onLinkedShell;
  }
};
