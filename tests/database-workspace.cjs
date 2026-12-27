const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require(process.env.STACKPORT_PLAYWRIGHT_PATH || 'playwright');

const root = process.env.STACKPORT_TEST_ROOT;
const data = process.env.STACKPORT_DATA_DIR;

async function runDatabaseWorkspace(verify) {
  assert.match(process.env.STACKPORT_CDP_URL, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.ok(root && data && path.isAbsolute(root) && path.isAbsolute(data));
  const browser = await chromium.connectOverCDP(process.env.STACKPORT_CDP_URL);
  try {
    const page = browser.contexts()[0].pages()[0];
    const errors = [];
    page.on('pageerror', error => errors.push(String(error)));
    page.setDefaultTimeout(12000);
    await page.setViewportSize({ width: 1360, height: 920 });
    await page.emulateMedia({ colorScheme: 'light' });
    await page.getByRole('button', { name: '명령 팔레트', exact: true }).waitFor();
    const invoke = (name, args) => page.evaluate(({ name, args }) => window.__TAURI_INTERNALS__.invoke(name, args), { name, args });
    const workspace = fs.realpathSync.native((await invoke('get_runtime_info')).data_directory);
    assert.equal(path.relative(fs.realpathSync.native(data), workspace), '');
    const relative = path.relative(fs.realpathSync.native(root), workspace);
    assert.ok(relative && !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep));
    assert.deepEqual(await invoke('list_projects'), [], 'Use a fresh test workspace');
    await verify(page, invoke);
    assert.deepEqual(errors, []);
  } finally { await browser.close(); }
}

module.exports = { runDatabaseWorkspace };
