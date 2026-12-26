// Called with the second, Windows-1252 SSH tab active in ssh-terminal-settings.cjs.
const assert = require('node:assert/strict');
const path = require('node:path');

module.exports = async function verifyTerminalSshInput({ page, streams, expectBytes, root }) {
  const active = page.locator('.terminal-panel:visible');
  const input = active.locator('.xterm-helper-textarea');
  const rows = active.locator('.xterm-rows');
  const { stream, chunks } = streams[1];
  const settings = page.getByRole('dialog', { name: '화면 설정', exact: true });
  const button = (parent, name) => parent.getByRole('button', { name, exact: true });
  const option = name => settings.getByRole('combobox', { name, exact: true });
  const rightClick = settings.getByRole('checkbox', { name: '우클릭으로 붙여넣기', exact: true });
  const viewport = page.viewportSize() || await page.evaluate(() => ({ width: innerWidth, height: innerHeight }));

  async function editInput() {
    if (!await settings.isVisible()) await button(active, '터미널 화면 설정').click();
    await settings.getByRole('tab', { name: '입력', exact: true }).click();
  }
  async function closeSettings() {
    await button(settings, '닫기').click();
    await settings.waitFor({ state: 'detached' });
    await input.focus();
  }

  // Keep one running trace to catch duplicate reports or input delivered out of order.
  let expected = Buffer.concat(chunks);
  async function expectMore(bytes) {
    expected = Buffer.concat([expected, Buffer.from(bytes, 'latin1')]);
    await expectBytes(1, expected);
  }
  async function keys(names, bytes) {
    for (const key of names) await page.keyboard.press(key);
    await expectMore(bytes);
  }
  async function rightButton() {
    const handled = await rows.locator(':scope > div').first().evaluate(row => {
      const screen = row.closest('.xterm-screen');
      const bounds = screen.getBoundingClientRect();
      // The server placed # in the last column. Use the real fitted grid, independent of DPI.
      const columns = row.textContent.indexOf('#') + 1;
      if (columns < 96) throw new Error('The resized terminal needs at least 96 columns.');
      const clientX = bounds.left + 95.5 * bounds.width / columns;
      const clientY = bounds.top + row.querySelector('span').getBoundingClientRect().height / 2;
      const fire = (type, buttons) => screen.dispatchEvent(new MouseEvent(type, {
        bubbles: true, cancelable: true, button: 2, buttons, clientX, clientY,
      }));
      fire('mousedown', 2);
      const intercepted = !fire('contextmenu', 2);
      fire('mouseup', 0);
      return intercepted;
    });
    assert.ok(handled, 'The terminal must intercept the context menu during mouse tracking.');
  }

  // Even a regression in the right-click handler must never reach the system clipboard.
  const clipboard = await page.evaluateHandle(() => {
    const original = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    let calls = 0;
    const record = async () => { calls++; return ''; };
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true, value: { readText: record, writeText: record },
    });
    return () => {
      if (original) Object.defineProperty(navigator, 'clipboard', original);
      else delete navigator.clipboard;
      return calls;
    };
  });
  const normal = rows.getByText('café €', { exact: true });
  const navigation = ['Backspace', 'Delete', 'Home', 'End', 'z'];
  let alternate = false;
  try {
    await editInput();
    await option('Backspace').selectOption('bs');
    await option('Delete').selectOption('del');
    await option('Home / End').selectOption('tilde');
    await rightClick.check();
    if (root) await settings.screenshot({ path: path.join(root, 'ssh-terminal-input.png') });
    await closeSettings();
    await keys(navigation, '\x08\x7f\x1b[1~\x1b[4~z');

    await editInput();
    await option('Home / End').selectOption('readline');
    await closeSettings();
    await keys(['Home', 'End'], '\x01\x05');
    await page.setViewportSize({ width: 2400, height: 900 });
    await page.waitForFunction(() =>
      document.querySelector('.terminal-panel:not([hidden]) .xterm-screen')?.clientWidth > 850);
    await normal.waitFor();

    alternate = true;
    stream.write('\x1b[?1049h\x1b[2J\x1b[?1h\x1b[?1000h\x1b[1;999H#\x1b[2;1HSP_ALT_VT200\r\n');
    await rows.getByText('SP_ALT_VT200', { exact: true }).waitFor();
    assert.equal(await normal.count(), 0);
    await keys(['ArrowUp', 'Home', 'End'], '\x1bOA\x01\x05');
    // Legacy VT200 reports column 96 as the raw byte 0x80, not UTF-8 or Windows-1252 text.
    await rightButton();
    await expectMore('\x1b[M\x22\x80\x21\x1b[M\x23\x80\x21');
    stream.write('\x1b[?1006hSP_ALT_SGR\r\n');
    await rows.getByText('SP_ALT_SGR', { exact: true }).waitFor();
    await rightButton();
    await expectMore('\x1b[<2;96;1M\x1b[<2;96;1m');
  } finally {
    try {
      if (alternate) stream.write('\x1b[?1006l\x1b[?1000l\x1b[?1l\x1b[?1049l');
      await page.setViewportSize(viewport);
      await editInput();
      await button(settings, '입력 기본값 복원').click();
      assert.equal(await rightClick.isChecked(), false);
      await closeSettings();
    } finally {
      const calls = await clipboard.evaluate(restore => restore());
      await clipboard.dispose();
      assert.equal(calls, 0, 'Mouse-aware SSH applications own the right button.');
    }
  }
  await normal.waitFor();
  await rows.getByText('SFTP_FOLLOW_SHELL_READY', { exact: true }).waitFor();
  assert.doesNotMatch(await rows.innerText(), /SP_ALT_/);
  await keys(navigation, '\x7f\x1b[3~\x1b[H\x1b[Fz');
};
