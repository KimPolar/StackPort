/* Run in a fresh, isolated WebView2 window, once with personal settings and
   once with STACKPORT_WORKSPACE_PROFILE defining branding, hidden and startup. */
const assert = require('node:assert/strict');
const path = require('node:path');
const { crc32, deflateSync } = require('node:zlib');
const { chromium } = require(process.env.STACKPORT_PLAYWRIGHT_PATH || 'playwright');

const root = process.env.STACKPORT_TEST_ROOT;
const managed = process.env.STACKPORT_WORKSPACE_PROFILE && JSON.parse(process.env.STACKPORT_WORKSPACE_PROFILE);
const role = (scope, kind, name) => scope.getByRole(kind, { name, exact: true });
const button = (scope, name) => role(scope, 'button', name);
const capture = (scope, name) => scope.screenshot({ path: path.join(root, 'workspace-profile-' + name + '.png') });

// A non-square badge with private metadata that should be lost on import.
function badge() {
  const uint = value => {
    const bytes = Buffer.alloc(4);
    bytes.writeUInt32BE(value);
    return bytes;
  };
  const chunk = (tag, bytes = Buffer.alloc(0)) => {
    const payload = Buffer.concat([Buffer.from(tag), bytes]);
    return Buffer.concat([uint(bytes.length), payload, uint(crc32(payload))]);
  };
  const width = 24, height = 16;
  const pixels = [];
  for (let y = 0; y < height; y++) {
    pixels.push(0);
    for (let x = 0; x < width; x++) {
      const mark = x >= 4 && x < 20 && (y < 6 && y >= 3 || y >= 10 && y < 13);
      pixels.push(...(mark ? [246, 255, 247, 255] : [18, 131, 110, 255]));
    }
  }
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    chunk('IHDR', Buffer.concat([uint(width), uint(height), Buffer.from([8, 6, 0, 0, 0])])),
    chunk('tEXt', Buffer.from('Comment\0private-profile-logo')),
    chunk('IDAT', deflateSync(Buffer.from(pixels))), chunk('IEND'),
  ]);
}

async function verify(page) {
  const dialog = role(page, 'dialog', '화면 설정');
  const title = dialog.getByLabel('앱 표시 이름', { exact: true });
  const notice = role(dialog, 'textbox', '시작 메시지');
  const brand = page.locator('.topbar .brand-name');
  const image = page.locator('.topbar .brand-mark img');
  const banner = role(page, 'region', '시작 메시지');
  const nav = role(page, 'navigation', '작업 도구');
  async function profile() {
    await button(page, '화면 설정').click();
    await role(dialog, 'tab', '프로필').click();
    await title.waitFor();
  }
  async function close() {
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'detached' });
  }
  async function startup(name, message) {
    await banner.waitFor();
    assert.equal(await brand.textContent(), name);
    assert.ok((await banner.textContent()).includes(message));
    assert.equal(await banner.locator('b').count(), 0);
  }
  await page.setViewportSize({ width: 1280, height: 820 });
  await page.emulateMedia({ colorScheme: 'light' });
  await nav.waitFor();
  // The 'other' phase alone switches custom directories. Run all four
  // processes with the same disposable WebView2 profile.
  const phase = process.env.STACKPORT_PROFILE_PHASE;
  if (phase) {
    const personal = { name: '고객 지원팀', message: '작업 전 대상 연결을 확인하세요.' };
    const selected = role(dialog, 'combobox', '시작 도구');
    const rdp = role(dialog, 'checkbox', '원격 화면 표시');
    const terminal = role(dialog, 'checkbox', '터미널 표시');
    const policy = phase === 'managed';
    if (phase === 'read' || policy) {
      const expected = policy ? managed.branding : personal;
      await startup(expected.name, expected.message);
      if (!policy) {
        await image.evaluate(img => img.decode());
        assert.equal(await button(nav, '네트워크').getAttribute('aria-current'), 'page');
        await capture(page, 'restored');
      }
    }
    await profile();
    if (!policy) await page.waitForFunction(() => document.querySelector('.profile-settings input[type=text]:enabled') !== null);
    assert.equal(await title.isDisabled(), policy);
    if (phase === 'write' || phase === 'other') {
      assert.equal(await title.inputValue(), '');
      assert.equal(await notice.inputValue(), '');
      assert.equal(await image.count(), 0);
      assert.equal(await banner.count(), 0);
      await title.fill(phase === 'write' ? personal.name : '두 번째 작업 공간');
      await notice.fill(phase === 'write' ? personal.message : '별도 안내');
      if (phase === 'write') {
        await dialog.getByLabel('로고 PNG 파일', { exact: true }).setInputFiles({ name: 'team.png', mimeType: 'image/png', buffer: badge() });
        await image.evaluate(img => img.decode());
      }
    }
    await role(dialog, 'tab', '작업 도구').click();
    if (phase === 'write') {
      await selected.selectOption('network');
      await terminal.uncheck();
    }
    assert.equal(await selected.inputValue(), policy ? 'files' : 'network');
    assert.equal(await rdp.isChecked(), !policy);
    assert.equal(await terminal.isChecked(), policy);
    if (policy) await button(dialog, '작업 도구 기본값 복원').click();
    await close();
    return;
  }
  if (managed) {
    const tools = { workspace: '데이터베이스', terminal: '터미널', files: '파일 탐색', rdp: '원격 화면', network: '네트워크', models: '모델' };
    const { branding, hidden, startup: chosen } = managed;
    async function checkPreset() {
      await startup(branding.name, branding.message);
      assert.equal(await button(nav, tools[chosen]).getAttribute('aria-current'), 'page');
      for (const key of hidden) assert.equal(await button(nav, tools[key]).count(), 0);
    }
    await checkPreset();
    await capture(page, 'managed-startup');
    // A managed toolbar may temporarily override a user's choices. Changing
    // its order must not copy the administrator's visibility into that user.
    const personal = { order: Object.keys(tools), hidden: ['terminal'], startup: 'network' };
    await page.evaluate(settings => localStorage.setItem('stackport.tools.v1', JSON.stringify(settings)), personal);
    await page.reload();
    await checkPreset();
    await profile();
    assert.equal(await title.inputValue(), branding.name);
    assert.equal(await notice.inputValue(), branding.message);
    assert.ok(await title.isDisabled() && await notice.isDisabled());
    await capture(dialog, 'managed');
    await role(dialog, 'tab', '작업 도구').click();
    const selection = role(dialog, 'combobox', '시작 도구');
    async function lockedTools() {
      assert.equal(await selection.inputValue(), chosen);
      assert.equal(await selection.isDisabled(), true);
      for (const [key, label] of Object.entries(tools)) {
        const shown = role(dialog, 'checkbox', label + ' 표시');
        assert.equal(await shown.isDisabled(), true);
        assert.equal(await shown.isChecked(), !hidden.includes(key));
      }
    }
    await lockedTools();
    await button(dialog, '파일 탐색 위로 이동').click();
    assert.equal(await selection.locator('option').nth(2).getAttribute('value'), 'files');
    await button(dialog, '작업 도구 기본값 복원').click();
    await lockedTools();
    assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage.getItem('stackport.tools.v1'))), personal);
    await capture(dialog, 'managed-tools');
    await close();
    await page.reload();
    await checkPreset();
    return;
  }

  const name = '개발 작업실';
  const message = '공유 개발 환경입니다. <b>운영 데이터</b> 사용 전 권한을 확인하세요.';
  assert.equal(await brand.textContent(), 'StackPort');
  await profile();
  const original = await title.inputValue();
  const file = dialog.getByLabel('로고 PNG 파일', { exact: true });
  await button(dialog, '로고 선택').waitFor();
  await title.fill(name);
  await notice.fill(message);
  await file.setInputFiles({ name: 'badge.png', mimeType: 'image/png', buffer: badge() });
  await image.waitFor({ state: 'attached' });
  const url = await image.getAttribute('src');
  assert.match(url, /^data:image\/png;base64,/);
  assert.equal(Buffer.from(url.split(',')[1], 'base64').includes('private-profile-logo'), false);
  await image.evaluate(img => img.decode());
  assert.deepEqual(await image.evaluate(img => [img.naturalWidth, img.naturalHeight]), [72, 72]);
  await capture(dialog, 'settings');
  await page.setViewportSize({ width: 390, height: 620 });
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.locator('html[data-color-scheme="dark"]').waitFor();
  await capture(dialog, 'narrow');
  assert.ok(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
  await page.setViewportSize({ width: 1280, height: 820 });
  await page.emulateMedia({ colorScheme: 'light' });
  await file.setInputFiles({ name: 'fake.png', mimeType: 'image/png', buffer: Buffer.from('plain text') });
  await dialog.getByRole('alert').filter({ hasText: /PNG/ }).waitFor();
  assert.equal(await image.getAttribute('src'), url, 'A bad image must preserve the previous badge.');
  await close();
  assert.equal(await banner.count(), 0, 'Editing the message must not show a startup banner mid-session.');
  await page.reload();
  await startup(name, message);
  assert.equal(await image.getAttribute('src'), url);
  await capture(page, 'startup');
  await button(banner, '시작 메시지 닫기').click();
  await banner.waitFor({ state: 'hidden' });
  await profile();
  assert.equal(await title.inputValue(), name);
  assert.equal(await notice.inputValue(), message);
  await button(dialog, '로고 지우기').click();
  await image.waitFor({ state: 'detached' });
  await close();
  await page.reload();
  await startup(name, message);
  assert.equal(await image.count(), 0);
  await profile();
  await button(dialog, '프로필 기본값 복원').click();
  assert.equal(await title.inputValue(), original);
  assert.equal(await notice.inputValue(), '');
  await close();
  await page.reload();
  await profile();
  assert.equal(await title.inputValue(), original);
  assert.equal(await notice.inputValue(), '');
  await close();
  assert.equal(await brand.textContent(), 'StackPort');
  assert.equal(await banner.count(), 0);
  assert.equal(await image.count(), 0);
}

async function main() {
  assert.ok(root && path.isAbsolute(root) && process.env.STACKPORT_CDP_URL, 'Use an isolated StackPort test root and CDP URL.');
  const browser = await chromium.connectOverCDP(process.env.STACKPORT_CDP_URL);
  const page = browser.contexts().flatMap(context => context.pages())[0];
  const errors = [];
  page.on('pageerror', error => errors.push(String(error)));
  try {
    await verify(page);
    assert.deepEqual(errors, []);
    console.log(process.env.STACKPORT_PROFILE_PHASE ? 'Workspace profile ' + process.env.STACKPORT_PROFILE_PHASE + ' passed.' :
      managed ? 'Managed branding, toolbar restrictions and startup passed.' :
      'Personal workspace branding, PNG normalization, startup message and reset passed.');
  } catch (error) {
    await capture(page, 'failure').catch(() => {});
    throw error;
  } finally { await browser.close(); }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
