// Attach to an isolated Windows StackPort instance started with the same STACKPORT_TEST_ROOT.
const { chromium } = require(process.env.STACKPORT_PLAYWRIGHT_PATH || 'playwright');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

async function main() {
  const root = process.env.STACKPORT_TEST_ROOT;
  if (!root || !path.isAbsolute(root) || path.resolve(root) === path.parse(root).root) {
    throw new Error('Set STACKPORT_TEST_ROOT to an isolated test directory.');
  }
  const bin = 'C:\\Program Files\\Git\\usr\\bin';
  for (const name of ['vim.exe', 'less.exe', 'nano.exe']) assert.ok(fs.existsSync(path.join(bin, name)), 'Missing ' + name);
  const work = fs.mkdtempSync(path.join(root, 'interactive apps '));
  const token = path.basename(work).slice(-6).toUpperCase();
  const file = 'lines-' + token + '.txt';
  const prefix = 'SP_' + token + '_';
  const line = n => prefix + String(n).padStart(3, '0');
  const source = Array.from({ length: 240 }, (_, i) => line(i + 1)).join('\n') + '\n';
  const edited = 'EDITED_' + source;
  const fixture = path.join(work, file);
  fs.writeFileSync(fixture, source, { flag: 'wx' });

  const browser = await chromium.connectOverCDP(process.env.STACKPORT_CDP_URL || 'http://127.0.0.1:9331');
  const page = browser.contexts().flatMap(context => context.pages())[0];
  if (!page) throw new Error('No isolated StackPort WebView2 page found.');
  page.setDefaultTimeout(12000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const active = page.locator('.terminal-panel:visible');
  const rows = active.locator('.xterm-rows');
  const input = active.locator('.xterm-helper-textarea');
  const row = text => rows.locator(':scope > div').filter({ hasText: text }).first();
  const button = name => page.getByRole('button', { name, exact: true });
  const wide = { width: 1380, height: 940 };
  const compact = { width: 990, height: 640 };
  let stage = 'open-cmd';
  const screenshot = () => page.screenshot({ path: path.join(root, 'terminal-' + stage + '.png') });

  async function enter(text) {
    await input.focus();
    await page.keyboard.insertText(text);
    await page.keyboard.press('Enter');
  }

  async function shellReady(product) {
    await row(new RegExp('^SP' + token + '>\\s*$')).waitFor();
    const factor = { vim: 173, less: 197, nano: 211 }[product];
    await enter('set /a ' + factor + '*317');
    await row(String(factor * 317)).waitFor();
    assert.equal(fs.readFileSync(fixture, 'utf8').replaceAll('\r\n', '\n'), edited);
  }

  async function pageForward(key) {
    const count = await rows.locator(':scope > div').filter({ hasText: prefix }).count();
    assert.ok(count > 5 && count < 100, 'Expected one page of fixture lines.');
    await page.keyboard.press(key);
    await row(line(count + 1)).waitFor();
    await row(line(1)).waitFor({ state: 'hidden' });
  }

  async function resize(size) {
    const before = await rows.locator(':scope > div').filter({ hasText: prefix }).count();
    await page.setViewportSize(size);
    // Count actual file rows after the application repaints, not just empty xterm cells.
    await page.waitForFunction(({ prefix, before, grow }) => {
      const screen = document.querySelector('.terminal-panel:not([hidden]) .xterm-rows');
      const count = [...screen.children].filter(row => row.textContent.includes(prefix)).length;
      return count > 5 && (grow ? count > before + 5 : count < before - 5);
    }, { prefix, before, grow: size === wide });
    await checkBounds();
  }

  async function checkBounds() {
    const offsets = await rows.evaluate(element => {
      const host = element.closest('.terminal-screen');
      const outer = host.getBoundingClientRect();
      const style = getComputedStyle(host);
      const screen = element.closest('.xterm-screen').getBoundingClientRect();
      return {
        right: outer.right - parseFloat(style.paddingRight) - screen.right,
        bottom: outer.bottom - parseFloat(style.paddingBottom) - screen.bottom,
      };
    });
    assert.ok(offsets.right >= -1 && offsets.bottom >= -1, 'Grid outside terminal content area ' + JSON.stringify(offsets));
  }

  try {
    await page.setViewportSize(wide);
    await button('터미널').click();
    await button('CMD 열기').press('Enter');
    const tab = page.getByRole('tab', { name: 'CMD 1', exact: true, selected: true });
    await tab.waitFor();
    await row('Microsoft Windows').waitFor();
    await enter('prompt SP' + token + '$G');
    await enter('if defined STACKPORT_TEST_ROOT cd /d "%STACKPORT_TEST_ROOT%\\' + path.basename(work) +
      '" && if exist "' + file + '" set /a 157*347');
    await row(String(157 * 347)).waitFor();

    // These environment changes live only in the new CMD process and its children.
    const homes = ['HOME', 'USERPROFILE', 'TMP', 'TEMP', 'TMPDIR', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME'];
    await enter(homes.map(key => 'set "' + key + '=%CD%"').join(' & '));
    const clear = ['VIM', 'VIMRUNTIME', 'VIMINIT', 'EXINIT', 'GVIMINIT', 'BASH_ENV', 'ENV', 'COLUMNS', 'LINES',
      'LESS', 'LESSOPEN', 'LESSCLOSE', 'LESSKEY', 'LESSKEYIN', 'LESSKEY_CONTENT', 'LESSKEY_CONTENT_SYSTEM',
      'LESSKEY_SYSTEM', 'LESSKEYIN_SYSTEM', 'LESSSECURE_ALLOW', 'LESS_IS_MORE', 'LESS_LINES', 'LESS_COLUMNS'];
    await enter(clear.map(key => 'set "' + key + '="').join(' & '));
    await enter('set "LC_ALL=C" & set "LANG=C" & set "TERM=xterm-256color" & set "LESSSECURE=1"' +
      ' & set "LESSNOCONFIG=1" & set "LESSHISTFILE=-" & set "LESSHISTSIZE=0"');
    await enter('cls');

    stage = 'vim-edit';
    await enter('"' + bin + '\\vim.exe" -Nu NONE -i NONE -n -Z -X --cmd "set nomodeline nobackup nowritebackup noundofile showmode" -- "' + file + '"');
    await row(line(1)).waitFor();
    await page.keyboard.press('i');
    await row('-- INSERT --').waitFor();
    await page.keyboard.type('EDITED_');
    await row('EDITED_' + line(1)).waitFor();
    await screenshot();
    await checkBounds();
    await page.keyboard.press('Escape');
    await row('-- INSERT --').waitFor({ state: 'hidden' });
    stage = 'vim-scroll';
    await pageForward('PageDown');
    await page.keyboard.type('G');
    await row(line(240)).waitFor();
    await screenshot();
    stage = 'vim-resized';
    await resize(compact);
    await row(line(240)).waitFor();
    await page.keyboard.type('gg');
    await row('EDITED_' + line(1)).waitFor();
    await screenshot();
    stage = 'vim-return';
    await enter(':wq');
    await shellReady('vim');
    await screenshot();

    stage = 'less-search';
    await enter('"' + bin + '\\less.exe" -+F -+X -+e -+E -L -- "' + file + '"');
    await row('EDITED_' + line(1)).waitFor();
    await pageForward('Space');
    await enter('/' + line(151));
    await row(new RegExp('^' + line(151) + '\\s*$')).waitFor();
    await screenshot();
    stage = 'less-resized';
    await resize(wide);
    await row(line(151)).waitFor();
    await screenshot();
    stage = 'less-scroll';
    await page.keyboard.type('G');
    await row(line(240)).waitFor();
    await screenshot();
    await page.keyboard.type('g');
    await row('EDITED_' + line(1)).waitFor();
    stage = 'less-return';
    await page.keyboard.press('q');
    await shellReady('less');
    await screenshot();

    stage = 'nano-scroll';
    await enter('"' + bin + '\\nano.exe" --ignorercfiles --restricted --view -- "' + file + '"');
    await row('GNU nano').waitFor();
    await row('EDITED_' + line(1)).waitFor();
    await pageForward('PageDown');
    await screenshot();
    stage = 'nano-resized';
    await resize(compact);
    await row('GNU nano').waitFor();
    await page.keyboard.press('Control+Home');
    await row('EDITED_' + line(1)).waitFor();
    await screenshot();
    stage = 'nano-return';
    await page.keyboard.press('Control+x');
    await row('GNU nano').waitFor({ state: 'hidden' });
    await shellReady('nano');
    await screenshot();
    assert.deepEqual(errors, []);
    page.once('dialog', dialog => dialog.accept());
    await button('CMD 1 터미널 닫기').click();
    await tab.waitFor({ state: 'detached' });
    console.log('Interactive Vim edit/save, less search, nano navigation, scroll, resize and CMD return passed.');
  } catch (error) {
    await page.screenshot({ path: path.join(root, 'terminal-interactive-failure.png'), timeout: 3000 }).catch(() => {});
    const message = String(error.message).split('\n')[0].slice(0, 220);
    const tail = await rows.evaluate(el => [...el.children].map(row => row.textContent.trim())
      .filter(Boolean).slice(-4).map(line => line.slice(0, 100)).join('\n'), undefined, { timeout: 1000 }).catch(() => '');
    const diagnostic = [stage, message, tail].filter(Boolean).join('\n');
    fs.writeFileSync(path.join(root, 'terminal-interactive-failure.txt'), diagnostic);
    throw new Error(diagnostic);
  } finally {
    await browser.close();
  }
}

main().catch(error => { console.error(error.message); process.exit(1); });
