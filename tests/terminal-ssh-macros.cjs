// Active PROD uses Windows-949. The separate DEV shell must not receive any bytes.
const assert = require('node:assert/strict');
const path = require('node:path');
const role = (scope, kind, name) => scope.getByRole(kind, { name, exact: true });
const button = (scope, name) => role(scope, 'button', name);

module.exports = async function verifySshMacros({ page, streams, root, expectBytes, command }) {
  const original = streams.map(({ chunks }) => chunks.length);
  const expected = streams.map(({ chunks }) => Buffer.concat(chunks));
  const { stream } = streams[0];
  const screen = page.locator('.terminal-panel:visible .xterm-rows');
  const modal = name => role(page, 'dialog', name);
  const library = modal('터미널 매크로');
  const list = role(library, 'list', '매크로 목록');
  const preview = modal('매크로 재생 검토');
  const confirmation = role(preview, 'textbox', '확인 문구');
  const play = button(preview, '재생');
  const result = modal('매크로 재생 기록');
  const log = role(result, 'list', '단계별 재생 기록');
  const back = button(result, '목록으로');
  const macros = [];
  const step = (text, waitFor, timeoutSeconds = 8) => ({ kind: 'command', text, waitFor, timeoutSeconds });
  const first = Buffer.concat([
    Buffer.from("echo SP_GATE '"), Buffer.from([0xc7, 0xd1, 0xb1, 0xdb]), Buffer.from(" QA'\r"),
  ]);
  const verify = async bytes => {
    if (bytes) expected[0] = Buffer.concat([expected[0], bytes]);
    await expectBytes(0, expected[0]);
    await expectBytes(1, expected[1]);
  };
  async function create(name, steps) {
    const macro = await command('save_terminal_macro', {
      write: { kind: 'create', input: { name, shell: 'posix', steps } },
    });
    macros.push(macro);
    return name;
  }
  async function prepare(name, parameter) {
    await button(list, name).click();
    const target = role(library, 'combobox', '재생 대상');
    const prod = target.getByRole('option', { name: /^SSH 1 · / });
    await target.selectOption(await prod.getAttribute('value'));
    if (parameter) await role(library, 'textbox', '문구').fill(parameter);
    await button(library, '재생 검토').click();
    await preview.waitFor();
    assert.equal(await confirmation.inputValue(), '');
    assert.ok(await play.isDisabled());
    await confirmation.fill('prod');
    assert.ok(await play.isDisabled());
    await confirmation.fill('PROD');
    assert.ok(await play.isEnabled());
    await verify();
  }
  async function finish(statuses) {
    await back.waitFor();
    const steps = log.getByRole('listitem');
    assert.equal(await steps.count(), statuses.length);
    for (const [i, status] of statuses.entries()) {
      assert.equal(await steps.nth(i).getByText(status, { exact: true }).count(), 1, await log.innerText());
    }
    await verify();
  }
  // Echo the real received bytes before the shared fixture's OSC 7 report.
  function echo(data) {
    if (data.length === 1 && data[0] === 0x0c) return;
    stream.write(data);
    if (data.at(-1) === 13) stream.write('\n');
  }
  try {
    for (const index of [1, 0]) {
      await page.getByRole('tab', { name: new RegExp('^SSH ' + (index + 1) + ' ') }).click();
      const prompt = 'user@host:/macro-' + index + '$';
      streams[index].stream.write('\r\n' + prompt + ' ');
      const box = await screen.boundingBox();
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await page.mouse.wheel(0, 2000);
      await screen.getByText(prompt, { exact: true }).waitFor();
    }
    stream.prependListener('data', echo);
    const normal = await create('운영 응답 확인', [
      step('echo SP_GATE {{문구}}', 'SP_GATE'), step('echo SP_END', 'SP_END'),
      { kind: 'key', key: 'Ctrl+L', timeoutSeconds: 8 },
    ]);
    const missing = await create('대기 시간 확인', [
      step('echo SP_ECHO_ONLY', 'SP_ECHO_ONLY', 1), step('echo SP_NEVER', ''),
    ]);
    const directory = await create('폴더 이동 확인', [
      step('cd /missing', ''), step('echo SP_NEVER', ''),
    ]);

    await button(page, '터미널 매크로').click();
    await prepare(normal, '한글 QA');
    if (root) await preview.screenshot({ path: path.join(root, 'ssh-macros-prod.png') });
    await button(preview, '취소').click();
    await library.waitFor();
    await verify();
    await prepare(normal, '한글 QA');
    await play.click();
    await verify(first);
    // Deliver the marker across packets. Even a complete match must wait for a fresh prompt.
    stream.write('SP_GA');
    await screen.getByText('SP_GA', { exact: true }).waitFor();
    await verify();
    stream.write('TE\r\n');
    await screen.getByText('SP_GATE', { exact: true }).waitFor();
    await verify();
    stream.write('user@host:/next$ ');
    await verify(Buffer.from('echo SP_END\r'));
    stream.write('SP_END\r\nuser@host:/done$ ');
    await verify(Buffer.from([0x0c]));
    stream.write('\r\nuser@host:/cleared$ ');
    await finish(['완료', '완료', '완료']);
    assert.doesNotMatch(await log.innerText(), /한글 QA/);
    await back.click();

    // A displayed command containing the wait text is not the command's output.
    await prepare(missing);
    await play.click();
    await verify(Buffer.from('echo SP_ECHO_ONLY\r'));
    stream.write('user@host:/timeout$ ');
    await finish(['실패', '미실행']);
    assert.match(await result.innerText(), /시간 초과/);
    if (root) await result.screenshot({ path: path.join(root, 'ssh-macros-timeout.png') });
    await back.click();

    // A nonzero shell integration status wins even when the expected output arrives.
    await prepare(normal, '한글 QA');
    await play.click();
    await verify(first);
    stream.write('SP_GATE\r\n\x1b]133;D;7\x07user@host:/failed$ ');
    await finish(['실패', '미실행', '미실행']);
    assert.match(await result.innerText(), /종료 코드 7/);
    await back.click();

    // No OSC status: a directory change error must not run the next step in the wrong folder.
    await prepare(directory);
    await play.click();
    await verify(Buffer.from('cd /missing\r'));
    stream.write('bash: cd: /missing: No such file or directory\r\nuser@host:/failed$ ');
    await finish(['실패', '미실행']);
    assert.match(await result.innerText(), /셸 오류/);
    await back.click();

    // A reviewed macro changed in a different window must not send even the first command.
    await prepare(directory);
    const previous = macros.pop();
    macros.push(await command('save_terminal_macro', {
      write: { kind: 'update', id: previous.id, revision: previous.revision,
        input: { name: directory, shell: 'posix', steps: [step('echo SP_NEVER', '')] } },
    }));
    await play.click();
    await finish(['실패', '미실행']);
    assert.match(await result.innerText(), /매크로가 변경/);
    await back.click();

    await prepare(normal, '한글 QA');
    await play.click();
    await verify(first);
    await button(result, '중지').click();
    await finish(['중지됨', '미실행', '미실행']);
    assert.match(await result.innerText(), /재생을 중단/);
    stream.write('SP_GATE\r\nuser@host:/late$ ');
    await screen.getByText('user@host:/late$', { exact: true }).waitFor();
    await button(result, '닫기').click();
    await result.waitFor({ state: 'detached' });
    await verify(); // A late response cannot restart the cancelled macro.
  } catch (error) {
    if (root) await page.screenshot({ path: path.join(root, 'ssh-macros-failure.png') }).catch(() => {});
    throw error;
  } finally {
    stream.removeListener('data', echo);
    streams.forEach(({ chunks }, i) => { chunks.length = original[i]; });
    for (const { id, revision } of macros) await command('delete_terminal_macro', { id, revision });
  }
};
