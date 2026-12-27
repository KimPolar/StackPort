// Run via STACKPORT_SFTP_AGENT_ONLY=1 in sftp-smoke.cjs. Both processes must
// inherit the same unique fixture pipe. Never connect to the user's agent.
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { once } = require('node:events');
const net = require('node:net');
const path = require('node:path');
const { AgentProtocol, utils } = require('ssh2');

const fingerprint = key => 'SHA256:' + createHash('sha256').update(key.getPublicSSH()).digest('base64').replace(/=+$/, '');
const role = (scope, kind, name) => scope.getByRole(kind, { name, exact: true });
const button = (scope, name) => role(scope, 'button', name);
const picker = scope => scope.getByLabel('에이전트 키', { exact: true });

async function startAgent(agentKey) {
  const pipe = process.env.SSH_AUTH_SOCK;
  assert.equal(process.platform, 'win32');
  assert.match(pipe, /^\\\\\.\\pipe\\stackport-fixture-agent-(?:[a-f0-9]{32}|[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})$/i);
  const selected = utils.parseKey(agentKey.private);
  const other = utils.parseKey(utils.generateKeyPairSync('ed25519').public);
  selected.comment = 'stackport-fixture-selected';
  other.comment = 'stackport-fixture-other';
  const state = { selected, other, identities: [], attempted: [], decline: false, binds: [], supportBind: false };
  const sockets = new Set();
  const agent = net.createServer(socket => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    const protocol = new AgentProtocol(false);
    socket.on('error', () => socket.destroy());
    protocol.on('error', () => socket.destroy());
    protocol.pipe(socket);
    socket.on('end', () => protocol.end());
    protocol.on('identities', request => {
      if (!state.stalled) protocol.getIdentitiesReply(request, state.identities);
    });
    protocol.on('sign', (request, key, data, flags) => {
      state.attempted.push(fingerprint(key));
      const signer = state.identities.find(item => item.isPrivateKey() && item.getPublicSSH().equals(key.getPublicSSH()));
      if (state.decline || !signer) return protocol.failureReply(request);
      if (key.type === 'ssh-rsa' && !['sha256', 'sha512'].includes(flags.hash)) return protocol.failureReply(request);
      protocol.signReply(request, signer.sign(data, flags.hash));
    });
    // AgentProtocol handles listing and signing, but not OpenSSH extensions.
    // Keep session-bind frames separate even across partial pipe reads.
    let pending = Buffer.alloc(0);
    socket.on('data', data => {
      pending = Buffer.concat([pending, data]);
      while (pending.length >= 4) {
        const length = pending.readUInt32BE(0);
        if (!length || length > 256 * 1024) return socket.destroy();
        if (pending.length < 4 + length) return;
        const frame = pending.subarray(0, 4 + length);
        pending = pending.subarray(frame.length);
        if (frame[4] === 27) {
          const bind = 'session-bind@openssh.com';
          const valid = frame.length > 9 + bind.length && frame.readUInt32BE(5) === bind.length
            && frame.toString('ascii', 9, 9 + bind.length) === bind && frame.at(-1) === 0;
          state.binds.push(valid ? state.supportBind : 'unexpected');
          socket.write(Buffer.from([0, 0, 0, 1, valid && state.supportBind ? 6 : 5]));
        } else {
          protocol.write(frame);
        }
      }
    });
  });
  agent.listen(pipe);
  await once(agent, 'listening');
  state.close = async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise(resolve => agent.close(resolve));
  };
  return state;
}

module.exports = async function verifyAgent({ page, command, server, profile, root, agentKey, challengeCode, waitForSshDisconnect, startHost, makeHost }) {
  const agent = await startAgent(agentKey);
  const { stats } = server;
  const selected = fingerprint(agent.selected);
  const other = fingerprint(agent.other);
  const files = role(page, 'region', '파일 탐색');
  const listing = role(files, 'region', '원격 파일').getByText('대시보드.txt', { exact: true });
  const test = button(files, '연결 테스트');
  const connect = button(files, 'SFTP 연결');
  const prod = files.getByLabel('운영 환경 확인', { exact: true });
  const ssh = role(page, 'dialog', 'SSH 연결');
  const shell = page.locator('[role=tabpanel]:visible .xterm-rows').getByText('SFTP_FOLLOW_SHELL_READY', { exact: true });
  const separate = role(page, 'dialog', '별도 SFTP 연결');
  const choose = async (scope, value = selected) => {
    const input = picker(scope);
    await input.selectOption(value);
    assert.equal(await input.inputValue(), value);
    assert.equal(await scope.getByLabel('개인 키 파일 경로').count(), 0);
    assert.equal(await scope.getByLabel('SSH 암호', { exact: true }).count(), 0);
  };
  const closeShell = async (host = server) => {
    page.once('dialog', dialog => dialog.accept());
    await page.getByRole('button', { name: /SSH \d+ .*터미널 닫기/ }).click();
    await waitForSshDisconnect(host);
  };

  try {
    assert.deepEqual(await command('list_ssh_agent_keys'), []);
    agent.stalled = true;
    await files.getByLabel('인증 방식').selectOption('agent');
    await files.getByText(/SSH 에이전트 응답 시간이 초과/).waitFor();
    assert.ok(await connect.isDisabled());
    agent.stalled = false;
    await button(files, '에이전트 키 새로고침').click();
    await files.getByText('에이전트에 등록된 키가 없습니다.', { exact: true }).waitFor();
    await prod.fill('PROD');
    assert.ok(await test.isDisabled());
    assert.ok(await connect.isDisabled());
    const otherName = agent.other.comment;
    agent.other.comment = agent.selected.comment;
    agent.identities = [agent.other, agent.selected];
    const keys = await command('list_ssh_agent_keys');
    assert.deepEqual(keys.map(key => key.fingerprint).sort(), [other, selected].sort());
    for (const key of keys) {
      assert.deepEqual(Object.keys(key).sort(), ['algorithm', 'comment', 'fingerprint']);
      assert.equal(key.algorithm, 'ssh-ed25519');
    }
    const refresh = button(files, '에이전트 키 새로고침');
    await refresh.click();
    await picker(files).locator('option[value="' + selected + '"]').waitFor({ state: 'attached' });
    for (const fp of [selected, other]) {
      const label = await picker(files).locator('option[value="' + fp + '"]').textContent();
      assert.ok(label.includes(fp.slice(-10)), 'Same-name keys should have distinct visible labels.');
    }
    agent.other.comment = otherName;
    assert.equal(await picker(files).inputValue(), '');
    assert.ok(await test.isDisabled());
    assert.ok(await connect.isDisabled());
    assert.deepEqual(agent.attempted, []);

    // Removing the chosen identity after selection must never substitute the
    // only remaining key or reuse the stale public key for signing.
    await choose(files);
    agent.identities = [agent.other];
    await connect.click();
    await files.getByText(/선택한 키가 SSH 에이전트에 없습니다/).waitFor();
    await waitForSshDisconnect(server);
    assert.deepEqual(agent.attempted, []);
    await refresh.click();
    await picker(files).locator('option[value="' + selected + '"]').waitFor({ state: 'detached' });
    assert.equal(await picker(files).inputValue(), '');
    assert.ok(await test.isDisabled());

    agent.identities = [agent.other, agent.selected];
    await refresh.click();
    await choose(files);
    agent.decline = true;
    await prod.fill('PROD');
    await connect.click();
    await files.getByText(/SSH 에이전트 서명/).waitFor();
    await waitForSshDisconnect(server);
    assert.deepEqual(agent.attempted, [selected]);
    assert.equal(stats.signatures, 0);
    assert.equal(stats.subsystem, 0);

    agent.decline = false;
    await choose(files);
    await prod.fill('PROD');
    await test.click();
    await files.getByText('SFTP 연결 테스트를 통과했습니다.', { exact: true }).waitFor();
    await waitForSshDisconnect(server);
    assert.deepEqual(agent.attempted, [selected, selected]);
    assert.equal(stats.signatures, 1);
    assert.equal(stats.subsystem, 1);
    assert.equal(stats.ptys.length, 0);

    agent.supportBind = true;
    await prod.fill('PROD');
    await connect.click();
    await listing.waitFor();
    assert.equal(stats.signatures, 2);
    assert.equal(stats.subsystem, 2);
    assert.equal(stats.ptys.length, 0);
    await button(files, 'SFTP 연결 끊기').click();
    await waitForSshDisconnect(server);

    // A rejected shared channel cannot trigger another agent signature.
    stats.sharedSftpFailure = 'reject';
    await button(role(page, 'navigation', '작업 도구'), '터미널').click();
    await button(page, 'SSH 운영 파일 서버 연결').click();
    await button(ssh, '지문 확인').click();
    await ssh.getByLabel('SSH 인증 방식').selectOption('agent');
    await ssh.getByLabel('운영 환경 확인: PROD 입력').fill('PROD');
    assert.ok(await button(ssh, '연결').isDisabled());
    await choose(ssh);
    const before = stats.transports;
    await button(ssh, '연결').click();
    await shell.waitFor();
    await button(files, '별도 SFTP 연결').click();
    assert.equal(stats.transports, before + 1);
    assert.equal(stats.sharedSftpFailures, 1);
    assert.equal(stats.signatures, 3);
    assert.equal(agent.attempted.length, 4);
    await button(separate, 'SSH 호스트 키 확인').click();
    await picker(separate).locator('option[value="' + selected + '"]').waitFor({ state: 'attached' });
    assert.equal(await separate.getByLabel('인증 방식').inputValue(), 'agent');
    assert.equal(await picker(separate).inputValue(), '');
    assert.equal(await separate.getByLabel('운영 환경 확인').inputValue(), '');
    await page.keyboard.press('Escape');
    await separate.waitFor({ state: 'detached' });
    await closeShell();

    stats.sharedSftpFailure = '';
    stats.requireSecondAfter = 'publickey';
    await button(page, 'SSH 연결').click();
    await ssh.getByLabel('호스트 또는 IP').fill('127.0.0.1');
    await ssh.getByLabel('포트', { exact: true }).fill(String(server.port));
    await ssh.getByLabel('사용자 이름').fill('stackport');
    await button(ssh, '지문 확인').click();
    await ssh.getByLabel('SSH 인증 방식').selectOption('agent_interactive');
    await choose(ssh);
    assert.equal(await ssh.getByLabel('연결이 끊기면 자동 재연결').count(), 0);
    await ssh.screenshot({ path: path.join(root, 'ssh-agent.png') });
    const viewport = page.viewportSize();
    await page.setViewportSize({ width: 385, height: 515 });
    await picker(ssh).scrollIntoViewIfNeeded();
    assert.ok(await ssh.evaluate(dialog => [dialog, dialog.querySelector('.ssh-connection-body')]
      .every(el => el.scrollWidth <= el.clientWidth + 1)
      && dialog.getBoundingClientRect().bottom <= innerHeight
      && dialog.getBoundingClientRect().top >= 0));
    await ssh.screenshot({ path: path.join(root, 'ssh-agent-narrow.png') });
    await page.setViewportSize(viewport);

    const transports = stats.transports;
    await button(ssh, '연결').click();
    const prompt = role(page, 'dialog', 'SSH 대화형 인증');
    await prompt.getByLabel('확인 코드:', { exact: true }).fill(challengeCode(1));
    await button(prompt, '응답 보내기').click();
    await shell.waitFor();
    await files.getByLabel('SFTP 연결 대상').getByText('SSH 터미널과 공유', { exact: true }).waitFor();
    await listing.waitFor();
    assert.equal(stats.transports, transports + 1);
    assert.equal(server.clients.size, 1);
    assert.equal(stats.signatures, 4);
    assert.equal(stats.passwords, 0);
    assert.equal(stats.ptys.length, 2);
    assert.equal(stats.interactiveRequests, 1);
    assert.equal(stats.interactiveAnswers, 1);
    assert.deepEqual(agent.attempted, Array(5).fill(selected));
    assert.ok(agent.binds.includes(true) && agent.binds.includes(false));
    assert.ok(!agent.binds.includes('unexpected'), 'No agent forwarding or unknown extensions.');
    const output = JSON.stringify([await command('list_audit_events', { before: null }),
      await command('get_workspace_resume'), await command('list_ssh_profiles', { projectId: profile.project_id })]);
    for (const value of [selected, other, agent.selected.comment, agent.other.comment, challengeCode(1), process.env.SSH_AUTH_SOCK]) {
      assert.ok(!output.includes(value), 'Do not persist agent paths, identities, or OTPs.');
    }
    await closeShell();

    // Use a distinct RSA key for the jump, retaining the original Ed25519
    // key only at the destination. A missing choice must block both logins.
    stats.requireSecondAfter = '';
    const jumpKey = utils.generateKeyPairSync('rsa', { bits: 2048 });
    const rsa = utils.parseKey(jumpKey.private);
    rsa.comment = 'stackport-fixture-gateway';
    agent.identities = [rsa, agent.selected];
    const jumpFingerprint = fingerprint(rsa);
    const host = makeHost();
    const gateway = await startHost(host, utils.parseKey(jumpKey.public), 0, false, undefined, profile);
    try {
      const jump = await command('create_ssh_profile', { projectId: profile.project_id, input: {
        name: '에이전트 경유', host: '127.0.0.1', port: gateway.port, username: 'stackport', environment: 'DEV',
      } });
      await page.reload();
      await page.getByLabel('프로젝트', { exact: true }).selectOption(profile.project_id);
      await button(page, '파일 탐색').click();
      await role(page, 'combobox', 'SSH 연결 선택').selectOption(profile.id);
      await button(page, '경유 서버 사용').click();
      const route = role(page, 'dialog', 'SSH 경유로 SFTP 연결');
      await button(route, '경유 서버 추가').click();
      await route.getByLabel('경유 1 서버').selectOption(jump.id);
      const first = role(route, 'group', '경유 1');
      const target = role(route, 'group', '대상 · ' + profile.name);
      for (const stage of [first, target]) await stage.getByLabel('인증 방식').selectOption('agent');
      await route.getByLabel('운영 환경 확인').fill('PROD');
      await choose(first, jumpFingerprint);
      const open = button(route, 'SFTP 연결');
      assert.ok(await open.isDisabled());
      assert.equal(await picker(target).inputValue(), '');
      await choose(target);
      assert.equal(await picker(first).inputValue(), jumpFingerprint);
      await route.screenshot({ path: path.join(root, 'ssh-agent-jump.png') });
      await open.click();
      await route.getByText(host.fingerprint, { exact: true }).waitFor();
      assert.equal(agent.attempted.length, 5, 'No signature before accepting the new jump host.');
      await route.getByLabel('별도로 받은 지문과 일치합니다').check();
      await button(route, '확인한 키 신뢰').click();
      await open.click();
      await listing.waitFor();
      assert.equal(gateway.stats.forwards, 1);
      assert.equal(gateway.stats.signatures, 1);
      assert.equal(stats.signatures, 5);
      assert.deepEqual(agent.attempted.slice(5), [jumpFingerprint, selected]);
      await button(files, 'SFTP 연결 끊기').click();
      await waitForSshDisconnect(server);
      await waitForSshDisconnect(gateway);

      await button(role(page, 'navigation', '작업 도구'), '터미널').click();
      await button(page, 'SSH 에이전트 경유 연결').click();
      await ssh.getByLabel('파일 탐색 함께 열기').uncheck();
      await ssh.getByLabel('SSH 인증 방식').selectOption('agent');
      await button(ssh, '지문 확인').click();
      await choose(ssh, jumpFingerprint);
      await button(ssh, '연결').click();
      await shell.waitFor();
      assert.equal(gateway.stats.signatures, 2);
      assert.equal(gateway.stats.ptys.length, 1);
      assert.equal(gateway.stats.subsystem, 0);
      assert.deepEqual(agent.attempted.slice(5), [jumpFingerprint, selected, jumpFingerprint]);
      await closeShell(gateway);
    } finally {
      await gateway.close();
    }
  } finally {
    await agent.close();
  }
  await assert.rejects(command('list_ssh_agent_keys'), /SSH 에이전트에 연결할 수 없습니다/);

  // The new project's explorer must not lose the first click to a deferred
  // reset of the previous project's SSH form.
  const project = page.getByLabel('프로젝트', { exact: true });
  const form = page.getByRole('dialog');
  await button(page, '새 프로젝트').click();
  await form.getByLabel('이름', { exact: true }).fill('SSH 전환 검증');
  await button(form, '저장').click();
  await form.waitFor({ state: 'detached' });
  const otherProject = await project.inputValue();
  assert.notEqual(otherProject, profile.project_id);
  for (const id of [otherProject, profile.project_id, otherProject, profile.project_id]) {
    await project.selectOption(id);
    await button(page, 'SSH 연결 추가').click();
    const name = form.getByLabel('연결 이름');
    await name.fill('SSH 입력 확인');
    assert.equal(await name.inputValue(), 'SSH 입력 확인');
    await button(form, '취소').click();
    await form.waitFor({ state: 'detached' });
  }
};
