// The first group member was skipped before authentication. Only two tabs are live.
const assert = require('node:assert/strict');
const { setTimeout: delay } = require('node:timers/promises');

const role = (scope, kind, name) => scope.getByRole(kind, { name, exact: true });
const button = (scope, name) => role(scope, 'button', name);

module.exports = async function verifyBatchGroup({ page, development, production, remote, tabList }) {
  const servers = [development, production];
  const profiles = ['02 개발 서버', '03 운영 서버'];
  const labels = profiles.map((name, i) => 'SSH ' + (i + 1) + ' · ' + name);
  const endpoints = servers.map(server => 'stackport@127.0.0.1:' + server.port);
  const clients = servers.map(server => new Set(server.clients));
  const command = 'echo SP_GROUP_CHECK';
  const requests = [[], []];
  const channels = [null, null];
  const dialog = role(page, 'dialog', 'SSH 일괄 실행');
  const targets = role(dialog, 'list', '입력 대상 목록');
  const results = role(dialog, 'list', '호스트별 실행 결과');
  assert.notEqual(development.port, production.port);
  for (const { stats } of servers) assert.equal(stats.onExec, undefined);
  try {
    servers.forEach(({ stats }, i) => {
      stats.onExec = (accept, reject, info, client) => {
        requests[i].push(info.command);
        if (!clients[i].has(client) || channels[i] || info.command !== command) return reject?.();
        channels[i] = accept();
        channels[i].allowHalfOpen = true;
        channels[i].resume();
      };
    });
    await button(page, '터미널 동시 입력').click();
    await role(page, 'radio', '일괄 실행').check();
    await role(dialog, 'combobox', '가상 그룹 선택').selectOption({ label: '서비스 점검' });
    assert.equal(await targets.getByRole('checkbox').count(), 2);
    assert.doesNotMatch(await targets.innerText(), /01 건너뛸 서버|localhost/);
    for (const label of labels) assert.ok(await role(targets, 'checkbox', label).isChecked());
    await role(dialog, 'textbox', '일괄 실행 명령').fill(command);
    await role(dialog, 'spinbutton', '제한 시간(초)').fill('12');
    await button(dialog, '실행 검토').click();
    for (const [i, name] of labels.entries()) {
      const row = targets.getByRole('listitem').filter({ hasText: name });
      await row.getByText(endpoints[i], { exact: true }).waitFor();
    }
    assert.ok(await button(dialog, '실행').isDisabled());
    await role(dialog, 'textbox', '확인 문구').fill('PROD');
    assert.deepEqual(requests, [[], []]);
    await button(dialog, '실행').click();

    // Neither server replies until both exec channels are open. A serial dispatch
    // would have to wait for the first command's timeout to reach the second.
    for (let i = 0; i < 120 && !channels.every(Boolean); i++) await delay(25);
    assert.ok(channels.every(channel => channel?.outgoing.state === 'open'), 'Expected concurrent SSH exec channels.');
    channels[1].stderr.write('SP_GROUP_NO_STATUS');
    channels[1].end(); // Deliberately omit exit-status.
    await dialog.getByText(/1\/2개 완료/).waitFor({ timeout: 3500 });
    channels[0].write('SP_GROUP_DEV_OK');
    channels[0].exit(0);
    channels[0].end();

    await results.waitFor();
    assert.equal(await results.getByRole('listitem').count(), 2);
    for (const [i, name] of labels.entries()) {
      const host = button(results, name);
      await host.getByText(endpoints[i], { exact: true }).waitFor();
      await host.getByText(i ? '실패' : '성공', { exact: true }).waitFor();
      await host.getByText(i ? '종료 코드 없음' : '종료 코드 0', { exact: true }).waitFor();
      await host.click();
      const output = label => dialog.getByLabel(label, { exact: true }).textContent();
      assert.equal(await output('표준 출력'), i ? '' : 'SP_GROUP_DEV_OK');
      assert.equal(await output('오류 출력'), i ? 'SP_GROUP_NO_STATUS' : '');
    }
    await dialog.getByRole('alert').filter({ hasText: /종료 코드/ }).waitFor();
    await button(dialog, '닫기').click();
    await dialog.waitFor({ state: 'detached' });

    // Make a fresh SFTP round trip on both shared connections, ending on PROD.
    for (const [i, server] of servers.entries()) {
      await role(tabList, 'tab', 'SSH ' + (i + 1) + ' · ' + endpoints[i]).click();
      await page.getByLabel('SFTP 연결 대상').getByText(profiles[i], { exact: true }).waitFor();
      await button(remote, '문서').click();
      await remote.getByText('보고서.txt', { exact: true }).waitFor();
      await button(remote, '원격 파일 상위 폴더').click();
      await remote.getByText('대시보드.txt', { exact: true }).waitFor();
      assert.equal(server.stats.passwords, 1);
      assert.equal(server.stats.ptys.length, 1);
      assert.equal(server.stats.subsystem, 1);
    }
    assert.deepEqual(requests, [[command], [command]]);
  } finally {
    for (const server of servers) delete server.stats.onExec;
    for (const channel of channels) if (channel?.writable) channel.end();
  }
};
