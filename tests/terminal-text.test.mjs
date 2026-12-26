import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { terminalText } from '../src/terminalText.ts';

const { Terminal } = createRequire(import.meta.url)('@xterm/xterm');

async function screen(t, cols, output) {
  const xterm = new Terminal({ allowProposedApi: true, cols, rows: 10 });
  t.after(() => xterm.dispose());
  await new Promise(resolve => xterm.write(output, resolve));
  return xterm.buffer.normal;
}

test('ConPTY padding at column 137 does not become part of the wrapped Korean TXT line', async t => {
  const text = 'W'.repeat(215) + '절' + 'Q'.repeat(175) + 'WRAPPED-TAIL';
  const padded = text + ' '.repeat(7);
  const buffer = await screen(t, 137, padded + '\r\n');
  assert.equal(buffer.getLine(2).getCell(136).getCode(), 32);
  assert.equal(terminalText(buffer, 137, true), text + '\r\n');
  assert.equal(terminalText(buffer, 137, false), padded + '\r\n');
  assert.equal(terminalText(buffer, 137, true, 64), null);
});

test('spaces inside wrapped lines, short rows and non-ASCII spacing survive', async t => {
  const buffer = await screen(t, 8, 'ABCDEF  12345   \r\nabc  \r\n\r\n1234567\u00a0\r\n');
  assert.equal(terminalText(buffer, 8, true), 'ABCDEF  12345\r\nabc  \r\n\r\n1234567\u00a0\r\n');
  assert.equal(terminalText(buffer, 8, false), 'ABCDEF  12345   \r\nabc  \r\n\r\n1234567\u00a0\r\n');
});

test('a wide character crossing the edge skips the empty cell but preserves typed spaces', async t => {
  const buffer = await screen(t, 8, 'abcdefg한글\r\n1234567 한글\r\n');
  for (const conpty of [true, false]) {
    assert.equal(terminalText(buffer, 8, conpty), 'abcdefg한글\r\n1234567 한글\r\n');
  }
});
