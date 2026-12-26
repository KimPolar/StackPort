import { test } from 'node:test';
import assert from 'node:assert/strict';
import { defaultTerminalInput, mapTerminalKey, readTerminalInput, saveTerminalInput } from '../src/terminalInput.ts';

const custom = { copyOnSelect: true, rightClickPaste: true, backspace: 'bs', deleteKey: 'del', homeEnd: 'tilde',
  confirmEveryPaste: true, pasteDelay: 5 };

test('clipboard actions are opt-in and only supported input preferences are stored', t => {
  let raw = '{}';
  t.after(() => Reflect.deleteProperty(globalThis, 'localStorage'));
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: () => raw, setItem: (_, value) => { raw = value; },
  } });
  assert.equal(defaultTerminalInput.copyOnSelect, false);
  assert.equal(defaultTerminalInput.rightClickPaste, false);
  assert.equal(saveTerminalInput({ ...custom, clipboard: 'do not retain' }), true);
  assert.deepEqual(JSON.parse(raw), custom);
  assert.deepEqual(readTerminalInput(), custom);
  raw = '{"backspace":"bs","rightClickPaste":true}';
  assert.deepEqual(readTerminalInput(), { ...defaultTerminalInput, backspace: 'bs', rightClickPaste: true });
  for (const delay of [-1, 1, '5', null, true, 3, 5, 10]) {
    raw = JSON.stringify({ pasteDelay: delay, confirmEveryPaste: 'yes' });
    assert.deepEqual(readTerminalInput(), { ...defaultTerminalInput, pasteDelay: [3, 5, 10].includes(delay) ? delay : 0 });
  }
  for (const data of ['{', 'null', '[]', '{"copyOnSelect":1,"rightClickPaste":"true","backspace":"echo","homeEnd":"any"}']) {
    raw = data;
    assert.deepEqual(readTerminalInput(), defaultTerminalInput);
  }
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, get() { throw Error(); } });
  assert.deepEqual(readTerminalInput(), defaultTerminalInput);
  assert.equal(saveTerminalInput(custom), false);
});

test('terminal key mappings send exact controls without overriding modifiers, IME or other keys', () => {
  for (const [key, sequence] of Object.entries({ Backspace: '\b', Delete: '\x7f', Home: '\x1b[1~', End: '\x1b[4~' })) {
    assert.equal(mapTerminalKey({ key }, defaultTerminalInput), undefined);
    assert.equal(mapTerminalKey({ key }, custom), sequence);
    for (const flag of ['isComposing', 'ctrlKey', 'shiftKey', 'altKey', 'metaKey']) {
      assert.equal(mapTerminalKey({ key, [flag]: true }, custom), undefined);
    }
  }
  const readline = { ...custom, homeEnd: 'readline' };
  assert.equal(mapTerminalKey({ key: 'Home' }, readline), '\x01');
  assert.equal(mapTerminalKey({ key: 'End' }, readline), '\x05');
  assert.equal(mapTerminalKey({ key: 'Enter' }, custom), undefined);
});
