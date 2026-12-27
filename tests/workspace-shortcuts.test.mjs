import assert from "node:assert/strict";
import { test } from "node:test";
import { shortcutReference } from "../src/shortcutReference.ts";
import {
  actionIds, defaultShortcuts, readShortcuts, saveShortcuts, shortcutAria, shortcutFor,
  shortcutKeys, shortcutMatches, shortcutProblem,
} from "../src/workspaceShortcuts.ts";

function key(code, options = {}) {
  return { code, key: code, ...options };
}

test("defaults have unique, editable assignments and respect layout, modifiers and composition", () => {
  for (const id of actionIds) assert.equal(shortcutProblem(defaultShortcuts, id, defaultShortcuts[id]), undefined);
  const command = key("KeyP", { key: "ㅔ", ctrlKey: true, shiftKey: true });
  assert.equal(shortcutFor(command, defaultShortcuts), "palette");
  assert.equal(shortcutFor({ ...command, ctrlKey: false, metaKey: true }, defaultShortcuts), "palette");
  for (const change of [{ ctrlKey: false }, { altKey: true }, { shiftKey: false }, { metaKey: true },
    { keyCode: 229 }, { isComposing: true }, { defaultPrevented: true }]) {
    assert.equal(shortcutFor({ ...command, ...change }, defaultShortcuts), undefined);
  }
  assert.equal(shortcutFor(key("F1"), defaultShortcuts), "shortcuts");
  assert.equal(shortcutFor(key("KeyE", { ctrlKey: true, shiftKey: true }), defaultShortcuts), "explorerSearch");
  assert.equal(shortcutFor(key("Tab", { ctrlKey: true }), defaultShortcuts), "nextTab");
  assert.equal(shortcutFor(key("Tab", { ctrlKey: true, shiftKey: true }), defaultShortcuts), "previousTab");
  assert.equal(shortcutFor(key("Tab", { metaKey: true }), defaultShortcuts), undefined);
  assert.equal(shortcutKeys(key("Digit1", { key: "!", ctrlKey: true, shiftKey: true })), "Ctrl+Shift+1");
  assert.equal(shortcutKeys(key("AltLeft", { key: "Alt", altKey: true })), "");
  assert.equal(shortcutAria("Ctrl+Shift+1"), "Control+Shift+1");
  assert.equal(shortcutAria(""), undefined);
});

test("reject duplicate, text, terminal, clipboard, global and SQL keys without guessing a replacement", () => {
  assert.match(shortcutProblem(defaultShortcuts, "palette", "Ctrl+Shift+Q"), /빠른 연결/);
  for (const protectedKey of ["Ctrl+C", "Ctrl+Shift+V", "Ctrl+Shift+C", "Ctrl+L", "Ctrl+Shift+L", "F11", "F12",
    "Ctrl+Alt+T", "Ctrl+Alt+F", "Ctrl+Shift+Enter", "Ctrl+Enter", "Ctrl+Shift+S", "Ctrl+S", "Ctrl+H",
    "Ctrl+Space", "Alt+F4", "Shift+F10", "Tab", "A", "1", "Escape", "Ctrl+Shift+unknown"]) {
    assert.ok(shortcutProblem(defaultShortcuts, "palette", protectedKey), protectedKey);
  }
  for (const candidate of ["Ctrl+Shift+K", "Ctrl+Shift+Y", "Ctrl+1", "Alt+9", "Ctrl+Shift+F8", ""]) {
    assert.equal(shortcutProblem(defaultShortcuts, "palette", candidate), undefined, candidate);
  }
  const cleared = { ...defaultShortcuts, quickConnect: "" };
  assert.equal(shortcutProblem(cleared, "palette", "Ctrl+Shift+Q"), undefined);
  assert.equal(shortcutFor(key("KeyQ", { ctrlKey: true, shiftKey: true }), cleared), undefined);
});

test("the saved preference contains only known overrides, can unbind and rejects unsafe or inconsistent data", () => {
  let value;
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
    getItem: () => value, setItem: (_, text) => { value = text; }, removeItem: () => { value = null; },
  } });
  try {
    const remapped = { ...defaultShortcuts, quickTerminal: "", palette: "Ctrl+Shift+K" };
    assert.equal(saveShortcuts({ ...remapped, sql: "unexpected" }), true);
    assert.deepEqual(JSON.parse(value), { palette: "Ctrl+Shift+K", quickTerminal: "" });
    assert.deepEqual(readShortcuts(), remapped);
    assert.equal(saveShortcuts({ ...remapped, focus: "Ctrl+Shift+K" }), false);
    assert.equal(saveShortcuts({ ...remapped, focus: "Ctrl+C" }), false);
    assert.deepEqual(readShortcuts(), remapped);
    assert.equal(saveShortcuts(defaultShortcuts), true);
    assert.equal(value, null);
    value = JSON.stringify({ files: "Ctrl+Shift+E", palette: "Ctrl+Shift+K" });
    const legacy = readShortcuts();
    assert.deepEqual(legacy, { ...defaultShortcuts, files: "Ctrl+Shift+E", palette: "Ctrl+Shift+K", explorerSearch: "" });
    assert.equal(saveShortcuts(legacy), true);
    assert.deepEqual(readShortcuts(), legacy);
    assert.equal(saveShortcuts({ ...legacy, explorerSearch: "Ctrl+Shift+E" }), false);
    for (value of ["{", "[]", '{"terminal":null}', '{"focus":"Ctrl+Enter"}', '{"focus":"F1"}']) {
      assert.deepEqual(readShortcuts(), defaultShortcuts);
    }
    Object.defineProperty(globalThis, "localStorage", { configurable: true, get() { throw Error("unavailable"); } });
    assert.equal(saveShortcuts(remapped), false);
    assert.deepEqual(readShortcuts(), defaultShortcuts);
  } finally { delete globalThis.localStorage; }
});

test("search handles Korean action names and key sequences with mixed spacing and case", () => {
  assert.equal(shortcutMatches("SQL control + Enter", "문서 실행", "Ctrl+Enter", "SQL"), true);
  assert.equal(shortcutMatches("빠른 연결", "빠른 연결", "Ctrl+Shift+Q"), true);
  assert.equal(shortcutMatches("CTRL+SHIFT+P", "명령 팔레트", "Ctrl+Shift+P"), true);
  assert.equal(shortcutMatches("팔레트 F1", "명령 팔레트", "Ctrl+Shift+P"), false);
});

test("fixed guide entries do not overlap default actions and explain engine-specific shortcuts", () => {
  const titles = new Set();
  for (const { title, group, keys, context } of shortcutReference) {
    assert.ok(title && group && keys && context);
    assert.ok(!titles.has(title));
    titles.add(title);
    assert.ok(!Object.values(defaultShortcuts).includes(keys));
  }
  const enter = shortcutReference.filter(row => shortcutMatches("SQL Ctrl+Enter", row.group, row.keys));
  assert.ok(enter.some(row => row.context.includes("SQLite")));
  assert.ok(enter.some(row => row.context.includes("SQL Server")));
});
