// Run on the first, Windows-949 PROD session in ssh-terminal-settings.cjs.
const assert = require('node:assert/strict');

module.exports = async function verifySshSnippets({ page, command, streams, korean, expectBytes, pasteDialog, decidePaste }) {
  const { stream, chunks } = streams[0];
  const initialCount = chunks.length;
  const active = page.locator('.terminal-panel:visible');
  const rows = active.locator('.xterm-rows');
  const normal = rows.getByText('한글갂', { exact: true });
  const role = (scope, kind, name) => scope.getByRole(kind, { name, exact: true });
  const button = (scope, name) => role(scope, 'button', name);
  const open = button(role(page, 'group', '터미널 작업'), '터미널 명령 스니펫');
  const library = role(page, 'dialog', '터미널 명령 스니펫');
  const entries = role(library, 'group', '스니펫 목록');
  const preview = library.getByLabel('입력 미리보기', { exact: true });
  const target = await page.getByRole('tab', { name: /^SSH 1 /, selected: true }).getAttribute('aria-label');
  const created = [];
  async function create(name, body) {
    const saved = await command('save_terminal_snippet', {
      projectId: null, write: { kind: 'create', snippet: { name, shell: 'posix', body } },
    });
    created.push(saved);
    return name;
  }
  async function select(name) {
    await open.click();
    await button(entries, name).click();
    await library.getByText('PROD', { exact: true }).waitFor();
  }
  async function review() {
    await button(library, '터미널에 입력').click();
    await library.waitFor({ state: 'detached' });
    await pasteDialog.getByText('PROD', { exact: true }).waitFor();
    await pasteDialog.getByText(target, { exact: true }).waitFor();
    await expectBytes(0, korean);
  }
  async function reviewText(name, value, expected) {
    await select(name);
    await role(library, 'textbox', '문구').fill(value);
    assert.equal(await preview.textContent(), expected);
    await review();
  }

  // Keep the original bytes throughout. A delayed send from any cancelled step
  // must also fail the exact comparison after approval.
  const approved = Buffer.concat([korean, Buffer.from("echo '"), korean, Buffer.from(" QA'")]);
  try {
    const plain = await create('운영 서버 한글 검증', 'echo {{문구}}');
    const sensitive = await create('민감한 변수 검증', 'echo {{token}}');
    await reviewText(plain, 'CANCELLED', 'echo CANCELLED');
    await decidePaste('취소');
    await expectBytes(0, korean);

    await select(sensitive);
    const token = library.getByLabel('token', { exact: true });
    const sample = 'sample-only-812';
    assert.equal(await token.getAttribute('type'), 'password');
    await token.fill(sample);
    assert.match(await preview.textContent(), /민감한 값/);
    assert.ok(!(await library.innerText()).includes(sample));
    await review();
    await pasteDialog.getByText(/비밀값/).waitFor();
    const exposed = await page.evaluate(value => document.body.innerHTML.includes(value) ||
      [...document.querySelectorAll('input, textarea')].some(el => el.value.includes(value)), sample);
    assert.equal(exposed, false, 'A sensitive argument survived in the DOM after review opened.');
    await decidePaste('취소');
    await select(sensitive);
    assert.equal(await token.inputValue(), '');
    await page.keyboard.press('Escape');
    await library.waitFor({ state: 'detached' });
    await expectBytes(0, korean);

    const stale = await create('승인 대기 중에 삭제', 'echo {{문구}}');
    await reviewText(stale, 'STALE', 'echo STALE');
    const removed = created.pop();
    await command('delete_terminal_snippet', { projectId: null, id: removed.id, revision: removed.revision });
    await decidePaste('붙여넣기');
    await active.getByRole('alert').filter({ hasText: /최신 스니펫/ }).waitFor();
    await expectBytes(0, korean);

    await reviewText(plain, 'ALT_SCREEN', 'echo ALT_SCREEN');
    stream.write('\x1b[?1049h\x1b[2J\x1b[HSP_SNIPPET_ALT\r\n');
    try {
      await rows.getByText('SP_SNIPPET_ALT', { exact: true }).waitFor();
      assert.equal(await normal.count(), 0);
      await decidePaste('붙여넣기');
      await active.getByRole('alert').filter({ hasText: /전체 화면.*스니펫/ }).waitFor();
      await expectBytes(0, korean);
    } finally {
      stream.write('\x1b[?1049l');
    }
    await normal.waitFor();
    await reviewText(plain, '한글갂 QA', "echo '한글갂 QA'");
    await decidePaste('붙여넣기');
    await expectBytes(0, approved);
    await active.getByRole('alert').filter({ hasText: /전체 화면.*스니펫/ }).waitFor({ state: 'detached' });
  } finally {
    for (const { id, revision } of created) {
      await command('delete_terminal_snippet', { projectId: null, id, revision });
    }
  }
  await expectBytes(0, approved); // No duplicated input, CR or LF after the command.
  chunks.length = initialCount;
};
