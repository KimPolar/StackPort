// Called by the two-tab loopback SSH fixture. Exec requests only select canned replies.
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');

const labels = ['SSH 1 · 운영 파일 서버', 'SSH 2 · 같은 서버 다른 설정'];
const mixed = 'echo SP_BATCH_RESULTS';
const large = 'echo SP_BATCH_LIMITS';
const timeout = 'echo SP_BATCH_TIMEOUT';
const stop = 'echo SP_BATCH_STOP';
const role = (scope, kind, name) => scope.getByRole(kind, { name, exact: true });

function scriptedExec(server, streams) {
  // The server sees identical credentials on both connections. Match each exec
  // channel to its original ssh2 shell transport, independent of request order.
  const clients = streams.map(({ stream }) => stream._client);
  assert.equal(new Set(clients).size, 2);
  assert.ok(clients.every(client => server.clients.has(client)));
  const requests = [[], []];
  const unexpected = [];
  const live = new Set();
  assert.equal(server.stats.onExec, undefined);
  server.stats.onExec = (accept, reject, { command }, client) => {
    const index = clients.indexOf(client);
    if (index < 0 || ![mixed, large, timeout, stop].includes(command)) {
      unexpected.push(index);
      return reject?.();
    }
    requests[index].push(command);
    const channel = accept();
    // The client may close stdin immediately. EOF must not end stdout or stderr.
    channel.allowHalfOpen = true;
    channel.resume();
    live.add(channel);
    channel.once('close', () => live.delete(channel));
    if (command === stop || (command === timeout && index === 1)) return;
    const reply = setTimeout(() => {
      if (!channel.writable || channel.outgoing.state !== 'open') return;
      if (command === large) {
        channel.write(Buffer.alloc(80 * 1024, 0x41 + index));
        channel.stderr.write('AFTER_LIMIT');
      } else if (command === timeout) {
        channel.write('SP_FINISHED_FIRST');
      } else if (index === 0) {
        channel.write(Buffer.from('SP_PROD \xc7\xd1\xb1\xdb', 'latin1'));
        channel.stderr.write('prod note');
      } else {
        channel.write(Buffer.from('SP_DEV caf\xe9 \x80', 'latin1'));
        channel.stderr.write('\x1b[31mdev failure\x1b[0m');
      }
      channel.exit(index === 1 && command === mixed ? 23 : 0);
      channel.end();
    }, index === 0 ? 100 : 40);
    channel.once('close', () => clearTimeout(reply));
  };
  return {
    check(expected) {
      assert.deepEqual(unexpected, [], 'Unexpected exec or a new connection was used.');
      assert.deepEqual(requests, [expected, expected], 'Each execution must use each existing transport once.');
    },
    async waitChannels(count) {
      for (let i = 0; i < 120 && live.size !== count; i++) await delay(25);
      assert.equal(live.size, count, 'Unexpected number of open exec channels.');
    },
    dispose() {
      delete server.stats.onExec;
      for (const channel of live) channel.end();
    },
  };
}

module.exports = async function verifySshBatch({ page, streams, server, root }) {
  const original = streams.map(({ chunks }) => Buffer.concat(chunks));
  const sessionCounts = () => [server.stats.passwords, server.stats.ptys.length, server.stats.subsystem];
  const before = sessionCounts();
  const dialog = role(page, 'dialog', 'SSH 일괄 실행');
  const button = name => role(dialog, 'button', name);
  const text = role(dialog, 'textbox', '일괄 실행 명령');
  const limit = role(dialog, 'spinbutton', '제한 시간(초)');
  const confirmation = role(dialog, 'textbox', '확인 문구');
  const run = button('실행');
  const reset = button('새 명령');
  const list = role(dialog, 'list', '호스트별 실행 결과');
  const hosts = labels.map(name => role(list, 'button', name));
  const failedOnly = role(dialog, 'checkbox', '실패만 보기');
  const output = name => dialog.getByLabel(name, { exact: true }).textContent();
  const fixture = scriptedExec(server, streams);
  const expected = [];

  // Verify the native checks independently of the dialog. The server rejects
  // unrecognized fixture commands and records even a single unexpected exec.
  async function checkNativeReview() {
    const ids = await page.locator('.terminal-tabs [role="tab"]').evaluateAll(tabs =>
      tabs.map(tab => tab.id.replace(/^terminal-tab-/, '')));
    assert.equal(ids.length, 2);
    const targets = ids.map((id, i) => ({
      id, endpoint: 'stackport@127.0.0.1:' + server.port, environment: i ? 'DEV' : 'PROD',
      encoding: i ? 'windows-1252' : 'windows-949',
    }));
    const execute = (changes = {}) => page.evaluate(async request => {
      const ipc = window.__TAURI_INTERNALS__;
      const token = ipc.transformCallback(() => {}, false);
      try { return await ipc.invoke('run_ssh_batch', { request, progress: '__CHANNEL__:' + token }); }
      finally { ipc.unregisterCallback(token); }
    }, { run_id: randomUUID(), targets, command: 'echo SP_BATCH_FORBIDDEN', timeout_seconds: 1, confirmation: 'PROD', ...changes });
    const run_id = randomUUID();
    await assert.rejects(execute({ run_id, confirmation: '' }), /확인 문구/);
    await assert.rejects(execute({ run_id }), /이미 처리한/);
    await assert.rejects(execute({ targets: [{ ...targets[0], environment: 'DEV' }, targets[1]], confirmation: '' }), /환경/);
    await assert.rejects(execute({ targets: [targets[0], { ...targets[1], endpoint: 'user@host:22' }] }), /호스트/);
    await assert.rejects(execute({ targets: [targets[0], targets[0]] }), /중복/);
    fixture.check([]);
  }

  async function capture(stage) {
    if (!root) return;
    for (const compact of [false, true]) {
      if (compact) await page.setViewportSize({ width: 365, height: 410 });
      const suffix = stage + (compact ? '-narrow' : '');
      await dialog.screenshot({ path: path.join(root, 'ssh-batch-' + suffix + '.png') });
      assert.ok(await dialog.evaluate(el => {
        const rect = el.getBoundingClientRect();
        return rect.left >= 0 && rect.top >= 0 && rect.right <= innerWidth && rect.bottom <= innerHeight &&
          el.scrollWidth <= el.clientWidth + 1;
      }), 'Batch dialog does not fit: ' + suffix);
    }
    await page.setViewportSize({ width: 1190, height: 790 });
  }
  async function review(value, seconds) {
    for (const name of labels) assert.ok(await role(dialog, 'checkbox', name).isChecked());
    await text.fill(value);
    await limit.fill(String(seconds));
    await button('실행 검토').click();
    assert.equal(await output('실행할 명령'), value);
    assert.equal(await confirmation.inputValue(), '');
    assert.ok(await run.isDisabled());
    await confirmation.fill('prod');
    assert.ok(await run.isDisabled());
    await confirmation.fill('PROD');
    assert.ok(await run.isEnabled());
    fixture.check(expected);
  }
  async function results(value) {
    await reset.waitFor();
    expected.push(value);
    await fixture.waitChannels(0);
    fixture.check(expected);
    assert.equal(await failedOnly.isChecked(), false);
    assert.equal(await list.getByRole('listitem').count(), 2);
  }
  async function select(index, code, minMs = 0) {
    const host = hosts[index];
    const exact = name => host.getByText(name, { exact: true });
    await exact('stackport@127.0.0.1:' + server.port).waitFor();
    await exact(index === 0 ? 'PROD' : 'DEV').waitFor();
    await exact(code === 0 ? '성공' : '실패').waitFor();
    await exact('종료 코드 ' + (code ?? '없음')).waitFor();
    const duration = await host.getByText(/^[\d,]+ms$/).textContent();
    assert.ok(Number(duration.replaceAll(',', '').slice(0, -2)) >= minMs, duration);
    await host.click();
    assert.equal(await host.getAttribute('aria-pressed'), 'true');
  }

  try {
    await checkNativeReview();
    await role(page, 'button', '터미널 동시 입력').click();
    await role(page, 'radio', '일괄 실행').check();
    await dialog.waitFor();
    assert.equal(await limit.inputValue(), '30');
    await role(dialog, 'combobox', '가상 그룹 선택').selectOption({ label: '입력 대상 서버' });

    // Windows-1252 cannot encode this command. Even the 949 target must receive nothing.
    await review('echo 한글', 8);
    await run.click();
    await dialog.getByRole('alert').filter({ hasText: /표현할 수 없는 문자/ }).waitFor();
    await button('수정').click();
    assert.equal(await text.inputValue(), 'echo 한글');
    assert.equal(await limit.inputValue(), '8');
    fixture.check([]);

    await review(mixed, 8);
    await capture('review');
    await run.click();
    await results(mixed);
    await select(1, 23, 20);
    assert.equal(await output('표준 출력'), 'SP_DEV café €');
    assert.equal(await output('오류 출력'), 'dev failure');
    await capture('results');
    await select(0, 0, 70);
    assert.equal(await output('표준 출력'), 'SP_PROD 한글');
    assert.equal(await output('오류 출력'), 'prod note');
    await failedOnly.check();
    assert.equal(await list.getByRole('listitem').count(), 1);
    assert.equal(await hosts[0].count(), 0);
    assert.equal(await hosts[1].getAttribute('aria-pressed'), 'true');
    assert.equal(await output('표준 출력'), 'SP_DEV café €');

    await reset.click();
    assert.equal(await text.inputValue(), '');
    await review(large, 10);
    await run.click();
    await results(large);
    for (const index of [0, 1]) {
      await select(index, 0);
      await dialog.getByText('일부 출력이 잘렸습니다.', { exact: true }).waitFor();
      assert.equal(await output('표준 출력'), (index ? 'B' : 'A').repeat(64 * 1024));
      assert.equal(await output('오류 출력'), 'AFTER_LIMIT');
    }
    await failedOnly.check();
    await dialog.getByText('실패한 호스트가 없습니다.', { exact: true }).waitFor();

    await reset.click();
    await review(timeout, 1);
    await run.click();
    await results(timeout);
    await select(1, null, 900);
    await dialog.getByRole('alert').filter({ hasText: /시간 초과/ }).waitFor();
    await select(0, 0);
    assert.equal(await output('표준 출력'), 'SP_FINISHED_FIRST');

    await reset.click();
    await review(stop, 30);
    await run.click();
    await fixture.waitChannels(2);
    await button('중단').click();
    await results(stop);
    for (const index of [0, 1]) {
      await select(index, null);
      await dialog.getByRole('alert').filter({ hasText: /중단/ }).waitFor();
    }
    await button('닫기').click();
    await dialog.waitFor({ state: 'detached' });
    fixture.check(expected);
    assert.deepEqual(sessionCounts(), before);
    for (const [i, { stream, chunks }] of streams.entries()) {
      assert.ok(stream.readable && stream.writable && !stream.destroyed);
      assert.deepEqual(Buffer.concat(chunks), original[i], 'A batch wrote to the interactive shell.');
    }
  } catch (error) {
    if (root) await page.screenshot({ path: path.join(root, 'ssh-batch-failure.png') }).catch(() => {});
    throw error;
  } finally {
    fixture.dispose();
  }
};
