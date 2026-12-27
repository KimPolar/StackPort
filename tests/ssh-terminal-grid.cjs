// Use STACKPORT_SSH_GRID_ONLY=1 with sftp-smoke.cjs and a fresh desktop profile.
// Also set STACKPORT_SSH_DETACH=1 to exercise a dropped shell in a native child window.
const assert = require('node:assert/strict');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');

const role = (scope, kind, name) => scope.getByRole(kind, { name, exact: true });
const button = (scope, name) => role(scope, 'button', name);

module.exports = async function verifySshTerminalGrid({ page, command, profile, server, password, root }) {
  const { host, port, username } = profile;
  assert.equal(host, '127.0.0.1');
  assert.equal(port, server.port);
  const input = { name: '분할 작업', host, port, username, environment: 'DEV' };
  await command('create_ssh_profile', { projectId: profile.project_id, input });
  await page.reload();
  await page.setViewportSize({ width: 1740, height: 950 });

  const login = role(page, 'dialog', 'SSH 연결');
  const tabs = role(page, 'tablist', '터미널 목록');
  const layout = role(page, 'combobox', '터미널 배치');
  const grid = page.locator('.terminal-grid');
  const slot = index => grid.locator('.terminal-cell[data-slot="' + index + '"]:visible');
  const remote = role(page, 'region', '원격 파일');
  const home = '/home/stackport';
  const docs = home + '/문서';
  const marker = n => 'GRID_SHELL_' + n;
  const shells = [];
  const childErrors = [];
  let child;
  const received = n => Buffer.concat(shells[n - 1].received).toString('utf8');
  const counts = () => [server.stats.passwords, server.stats.ptys.length, server.stats.subsystem];

  server.stats.onLinkedShell = (stream, client) => {
    const received = [];
    stream.on('data', bytes => received.push(bytes));
    shells.push({ client, stream, received });
    stream.write(marker(shells.length) + '\r\n');
  };

  async function files(directory) {
    await remote.getByText(directory === home ? '대시보드.txt' : '보고서.txt', { exact: true }).waitFor();
    assert.equal(await remote.getByLabel('원격 파일 경로', { exact: true }).inputValue(), directory);
    await page.getByLabel('SFTP 연결 대상').getByText('SSH 터미널과 공유', { exact: true }).waitFor();
  }

  async function open() {
    const number = shells.length + 1;
    await button(page, 'SSH ' + input.name + ' 연결').click();
    assert.ok(await login.getByLabel('파일 탐색 함께 열기').isChecked());
    await button(login, '지문 확인').click();
    await role(login, 'checkbox', '연결이 끊기면 자동 재연결').check();
    await login.getByLabel('SSH 암호', { exact: true }).fill(password);
    await button(login, '연결').click();
    await login.waitFor({ state: 'detached' });
    await grid.locator('.terminal-panel:visible .xterm-rows').getByText(marker(number), { exact: true }).waitFor();
    await files(home);
  }

  async function pane(index, number, active) {
    const cell = slot(index);
    await cell.locator('.xterm-rows').getByText(marker(number), { exact: true }).waitFor({ timeout: 16000 });
    const id = await cell.locator('.terminal-panel').getAttribute('id');
    const tab = tabs.getByRole('tab', { name: new RegExp('^SSH ' + number + ' '), selected: active });
    await tab.waitFor();
    assert.equal(await tab.getAttribute('aria-controls'), id);
    assert.equal((await cell.getAttribute('data-active')) === 'true', active);
    assert.equal(await cell.locator('.terminal-error').count(), 0);
    return id;
  }

  async function activate(index, number, directory) {
    await slot(index).locator('.xterm-screen').click();
    await pane(index, number, true);
    await files(directory);
    await slot(index).locator('.xterm-helper-textarea:focus').waitFor({ state: 'attached' });
  }

  async function close(number) {
    const tab = tabs.getByRole('tab', { name: new RegExp('^SSH ' + number + ' ') });
    const name = await tab.getAttribute('aria-label');
    page.once('dialog', prompt => prompt.accept());
    await button(tabs, name + ' 터미널 닫기').click();
    await tab.waitFor({ state: 'detached' });
  }

  async function detachThird() {
    const browser = page.context().browser();
    const pages = () => browser.contexts().flatMap(context => context.pages());
    const before = new Set(pages());
    await button(slot(0), '별도 창으로 분리').click();
    const deadline = Date.now() + 15000;
    while (!child && Date.now() < deadline) {
      child = pages().find(win => !before.has(win) && win.url().includes('#terminal-window='));
      if (!child) await delay(100);
    }
    assert.ok(child, 'Missing detached SSH WebView2 target.');
    const url = new URL(child.url());
    assert.equal(url.origin, new URL(page.url()).origin);
    assert.match(url.hash, /^#terminal-window=[0-9a-f]{32}$/);
    child.setDefaultTimeout(15000);
    child.on('pageerror', error => childErrors.push(String(error)));
    await button(slot(0), '탭으로 복귀').waitFor();
    await slot(0).locator('.xterm-screen').waitFor({ state: 'hidden' });
    const terminal = child.locator('.detached-terminal');
    const rows = terminal.locator('.xterm-rows');
    await rows.getByText(marker(3), { exact: true }).waitFor();
    await terminal.getByText('DEV', { exact: true }).waitFor();
    await terminal.locator('.xterm-helper-textarea').focus();
    // Both parsers see the query, but only the owner should answer it.
    shells[2].stream.write('\x1b[6nGRID_CURSOR_QUERY\r\n');
    await rows.getByText('GRID_CURSOR_QUERY', { exact: true }).waitFor();
    for (let i = 0; !received(3).includes('R') && i < 100; i++) await delay(25);
    assert.match(received(3), /^\x1b\[\d+;\d+R$/);
    await child.keyboard.insertText('DETACHED');
    await child.keyboard.press('Enter');
    await rows.getByText('SFTP_FOLLOW_PATH_REPORTED', { exact: true }).waitFor();
    assert.match(received(3), /^\x1b\[\d+;\d+RDETACHED\r$/, 'Device reply and command must each be sent once.');
    assert.equal(received(2), 'FOREGROUND\r');
    await files(docs);
    assert.deepEqual(counts(), [3, 3, 3], 'Detachment should reuse the authenticated transport, PTY and SFTP channel.');
    assert.ok(server.clients.has(shells[2].client));
  }

  async function returnDroppedWindow() {
    const terminal = child.locator('.detached-terminal');
    await terminal.getByText('SSH 연결이 끊어졌습니다. 원래 탭에서 재연결 상태를 확인하세요.', { exact: true }).waitFor();
    const rows = terminal.locator('.xterm-rows');
    await rows.getByText(marker(3), { exact: true }).waitFor();
    await rows.getByText('SFTP_FOLLOW_PATH_REPORTED', { exact: true }).waitFor();
    assert.doesNotMatch(await rows.innerText(), /GRID_SHELL_4/);
    await terminal.locator('.xterm-helper-textarea').focus();
    await child.keyboard.type('STALE');
    await child.keyboard.press('Enter');
    await terminal.screenshot({ path: path.join(root, 'ssh-detached-dropped.png') });
    await Promise.all([child.waitForEvent('close'), button(terminal, '탭으로 복귀').click()]);
    assert.deepEqual(childErrors, []);
    assert.equal(received(4), '', 'Input from the disconnected window must not reach its replacement.');
    assert.equal(received(2), 'FOREGROUND\r');
    assert.match(received(3), /^\x1b\[\d+;\d+RDETACHED\r$/);
    await files(home);
  }

  try {
    // Both tabs point at the same profile, so endpoint matching cannot distinguish them.
    await open();
    await open();
    await layout.selectOption('side');
    const firstId = await pane(0, 1, false);
    const secondId = await pane(1, 2, true);
    assert.notEqual(firstId, secondId);
    await button(remote, '문서').click();
    await files(docs);
    await activate(0, 1, home);
    const review = role(page, 'dialog', 'SSH 터미널에 경로 입력');
    await button(remote, '터미널에 경로 입력').click();
    await review.getByText('SSH 탭 1', { exact: true }).waitFor();
    const cd = "cd '" + home + "'";
    assert.equal(await review.locator('code').textContent(), cd);
    await button(review, '명령 입력').click();
    await review.waitFor({ state: 'detached' });
    await slot(0).locator('.xterm-helper-textarea:focus').waitFor({ state: 'attached' });
    for (let i = 0; !received(1).endsWith("'") && i < 100; i++) await delay(25);
    assert.equal(received(1), cd, 'The reviewed directory goes only to the selected shell without Enter.');
    assert.equal(received(2), '');
    await activate(1, 2, docs);
    assert.deepEqual(counts(), [2, 2, 2]);

    // A background replacement must neither steal focus nor change the visible SFTP directory.
    shells[0].client._sock.destroy();
    const replacementId = await pane(0, 3, false);
    assert.notEqual(replacementId, firstId);
    assert.equal(await pane(1, 2, true), secondId);
    await files(docs);
    assert.ok(await slot(1).locator('.xterm-helper-textarea').evaluate(el => el === document.activeElement));
    await page.keyboard.insertText('FOREGROUND');
    await page.keyboard.press('Enter');
    await slot(1).locator('.xterm-rows').getByText('SFTP_FOLLOW_PATH_REPORTED', { exact: true }).waitFor();
    assert.equal(received(2), 'FOREGROUND\r');
    assert.equal(received(3), '', 'Never replay the directory input on the replacement transport.');
    await activate(0, 3, home);
    assert.deepEqual(counts(), [3, 3, 3]);
    await page.screenshot({ path: path.join(root, 'ssh-terminal-grid.png') });

    // Dropping the selected shell should replace its slot and reattach files on the fresh channel.
    await button(remote, '문서').click();
    await files(docs);
    if (process.env.STACKPORT_SSH_DETACH === '1') await detachThird();
    shells[2].client._sock.destroy();
    const freshId = await pane(0, 4, true);
    assert.notEqual(freshId, replacementId);
    assert.equal(await pane(1, 2, false), secondId);
    await files(home);
    assert.deepEqual(counts(), [4, 4, 4]);
    assert.equal(received(4), '');
    assert.equal(await tabs.getByRole('tab').count(), 4);
    if (child) {
      await returnDroppedWindow();
      assert.equal(await pane(0, 4, true), freshId);
    }
    for (const number of [1, 3]) {
      await tabs.getByRole('tab', { name: new RegExp('^SSH ' + number + ' ') }).click();
      assert.equal(await pane(0, number, true), number === 1 ? firstId : replacementId);
      await slot(0).getByText(/재연결 완료/).first().waitFor();
      if (child && number === 3) {
        await slot(0).locator('.xterm-rows').getByText('GRID_CURSOR_QUERY', { exact: true }).waitFor();
        assert.equal(await button(slot(0), '탭으로 복귀').count(), 0);
        assert.equal(received(4), '');
      }
      assert.equal(await pane(1, 2, false), secondId);
    }
    await tabs.getByRole('tab', { name: /^SSH 4 / }).click();
    await files(home);
    await close(1);
    await close(3);
    assert.equal(await pane(0, 4, true), freshId);
    await activate(1, 2, docs);
    await close(4);
    await files(docs);
    assert.equal(await grid.locator('.terminal-panel:visible').count(), 1);
    assert.deepEqual(counts(), [4, 4, 4]);
    await close(2);
    await remote.getByText('보고서.txt', { exact: true }).waitFor({ state: 'hidden' });
    for (let i = 0; server.clients.size && i < 100; i++) await delay(50);
    assert.equal(server.clients.size, 0, 'No linked shell or file transport should survive tab closure.');
  } catch (error) {
    if (child && !child.isClosed()) {
      await child.screenshot({ path: path.join(root, 'ssh-detached-failure.png') }).catch(() => {});
    }
    await page.screenshot({ path: path.join(root, 'ssh-terminal-grid-failure.png') }).catch(() => {});
    throw error;
  } finally {
    delete server.stats.onLinkedShell;
  }
};
