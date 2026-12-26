const assert = require('node:assert/strict');
const path = require('node:path');

module.exports = async function verifyTerminalClipboard(page) {
  const role = (parent, kind, name) => parent.getByRole(kind, { name, exact: true });
  const panel = page.locator('.terminal-panel:visible');
  const input = panel.locator('.xterm-helper-textarea');
  const rows = panel.locator('.xterm-rows');
  const paste = role(page, 'dialog', '터미널 붙여넣기 확인');
  const cancel = role(paste, 'button', '취소');
  const confirm = role(paste, 'button', '붙여넣기');
  const delay = role(paste, 'combobox', '입력 지연');
  const screenshot = async (locator, name) => {
    if (process.env.STACKPORT_TEST_SCREENSHOT) {
      await locator.screenshot({ path: path.join(path.dirname(process.env.STACKPORT_TEST_SCREENSHOT), name + '.png') });
    }
  };
  async function eventPaste(text) {
    await input.focus();
    await input.evaluate((element, value) => {
      const clipboardData = new DataTransfer();
      clipboardData.setData('text/plain', value);
      element.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData }));
    }, text);
  }
  // The fixture runs hidden. Simulate the active desktop window and never use the OS clipboard.
  const client = await page.context().newCDPSession(page);
  await client.send('Emulation.setFocusEmulationEnabled', { enabled: true });
  const original = await page.evaluate(() => ({ width: innerWidth, height: innerHeight }));
  await page.evaluate(() => {
    const data = { reads: 0, writes: [], text: '' };
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
      data,
      async readText() {
        data.reads++;
        if (data.defer) return new Promise(resolve => { data.release = resolve; });
        return data.text;
      },
      async writeText(text) { data.writes.push(text); },
    } });
  });
  try {
    await eventPaste('set /a 198+703\r\nset /a 600+302\r\n');
    await paste.getByText(/여러 줄/).waitFor();
    assert.ok(await cancel.evaluate(button => button === document.activeElement));
    assert.match(await paste.innerText(), /CMD 1/);
    assert.doesNotMatch(await paste.innerText(), /198\+703/);
    await page.keyboard.press('Enter');
    await paste.waitFor({ state: 'detached' });
    await eventPaste('set /a 198+703\n');
    await delay.selectOption('3');
    await confirm.click();
    await paste.getByText('3초 후 붙여넣습니다.').waitFor();
    await page.evaluate(() => window.dispatchEvent(new Event('blur')));
    await paste.getByText(/대기를 취소/).waitFor();
    await page.keyboard.press('Escape');
    await paste.waitFor({ state: 'detached' });

    const settings = role(page, 'dialog', '화면 설정');
    async function editInput() {
      await role(panel, 'button', '터미널 화면 설정').click();
      await role(settings, 'tab', '터미널').press('ArrowRight');
      await role(settings, 'tabpanel', '입력').waitFor();
    }
    await editInput();
    const policy = role(settings, 'combobox', '붙여넣기 확인');
    const initialDelay = role(settings, 'combobox', '확인 후 입력 지연');
    assert.equal(await policy.inputValue(), 'risk');
    assert.equal(await initialDelay.inputValue(), '0');
    await policy.selectOption('always');
    await initialDelay.selectOption('5');
    for (const label of ['마우스로 선택하면 자동 복사', '우클릭으로 붙여넣기']) {
      const toggle = role(settings, 'checkbox', label);
      assert.equal(await toggle.isChecked(), false);
      await toggle.check();
    }
    await screenshot(settings, 'terminal-input-settings');
    await role(settings, 'button', '닫기').click();
    await eventPaste('echo SP-ORDINARY');
    await paste.getByText(/한 줄을 붙여넣을까요/).waitFor();
    assert.equal(await delay.inputValue(), '5');
    assert.equal(await paste.locator('.terminal-paste-warning').count(), 0);
    assert.doesNotMatch(await paste.innerText(), /SP-ORDINARY/);
    await screenshot(paste, 'terminal-paste-ordinary');
    await delay.selectOption('3');
    await confirm.click();
    await paste.getByText('3초 후 붙여넣습니다.').waitFor();
    await cancel.click();
    await paste.waitFor({ state: 'detached' });
    assert.doesNotMatch(await rows.innerText(), /SP-ORDINARY/);
    const cell = rows.getByText('26441', { exact: false }).first();
    const bounds = await cell.boundingBox();
    await page.mouse.dblclick(bounds.x + 4, bounds.y + bounds.height / 2);
    await page.waitForFunction(() => navigator.clipboard.data.writes.length === 1, null, { timeout: 4000 });
    await page.keyboard.press('Control+Shift+C');
    assert.deepEqual(await page.evaluate(() => navigator.clipboard.data.writes), ['26441', '26441']);
    await page.keyboard.press('Control+Shift+F');
    await panel.getByLabel('터미널 출력 검색어').fill('137');
    await panel.getByLabel('터미널 출력 검색어').press('Enter');
    await panel.locator('.xterm-find-result-decoration').first().waitFor();
    await page.keyboard.press('Escape');
    assert.equal(await page.evaluate(() => navigator.clipboard.data.writes.length), 2, 'Search must not replace the clipboard.');
    await page.evaluate(() => { navigator.clipboard.data.text = 'password=fixture-only'; });
    await panel.locator('.xterm-screen').click({ button: 'right' });
    await paste.getByText(/비밀값/).waitFor();
    assert.equal(await delay.inputValue(), '5', 'The confirmation override should affect one paste only.');
    assert.equal(await page.evaluate(() => navigator.clipboard.data.reads), 1);
    await page.setViewportSize({ width: 365, height: 410 });
    await delay.selectOption('5');
    assert.ok(await paste.evaluate(dialog => dialog.scrollWidth <= dialog.clientWidth));
    assert.ok(await confirm.evaluate(button => button.getBoundingClientRect().bottom <= innerHeight));
    await screenshot(paste, 'terminal-paste-compact');
    await role(paste, 'button', '닫기').click();
    await page.setViewportSize(original);

    await input.focus();
    await page.evaluate(() => { navigator.clipboard.data.text = 'set /a 181*23\r\n'; });
    await page.keyboard.press('Control+Shift+V');
    await delay.selectOption('3');
    await page.evaluate(() => { navigator.clipboard.data.text = 'set /a 198+703\r\n'; });
    const start = Date.now();
    await confirm.click();
    await paste.getByText('3초 후 붙여넣습니다.').waitFor();
    assert.ok(await confirm.isDisabled());
    await screenshot(paste, 'terminal-paste-countdown');
    assert.doesNotMatch(await rows.innerText(), /181\*23/);
    await paste.waitFor({ state: 'detached', timeout: 7000 });
    assert.ok(Date.now() - start >= 2900, 'Delayed paste was sent early.');
    await rows.getByText('4163', { exact: false }).first().waitFor();
    assert.doesNotMatch(await rows.innerText(), /198\+703|901|fixture-only/);
    assert.equal(await page.evaluate(() => navigator.clipboard.data.reads), 2, 'Use the original confirmed snapshot.');
    await input.focus();
    await page.evaluate(() => { navigator.clipboard.data.defer = true; });
    await page.keyboard.press('Control+Shift+V');
    await page.waitForFunction(() => Boolean(navigator.clipboard.data.release));
    await page.keyboard.press('Escape');
    await page.evaluate(() => navigator.clipboard.data.release('password=stale-read'));
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.equal(await paste.count(), 0, 'Do not insert delayed clipboard reads after a new keystroke.');
    await editInput();
    await role(settings, 'button', '입력 기본값 복원').click();
    assert.equal(await policy.inputValue(), 'risk');
    assert.equal(await initialDelay.inputValue(), '0');
    await role(settings, 'button', '닫기').click();
    await eventPaste('set /a 371+42');
    await rows.getByText('371+42', { exact: false }).first().waitFor();
    assert.equal(await paste.count(), 0);
    await page.keyboard.press('Enter');
    await rows.getByText('413', { exact: false }).first().waitFor();
  } finally {
    await page.evaluate(() => { delete navigator.clipboard; });
    await client.detach();
  }
};
