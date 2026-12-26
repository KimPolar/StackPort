import assert from "node:assert/strict";
import { test } from "node:test";
import { quickTerminalAction, quickTerminalKey } from "../src/quickTerminal.ts";

test("only unmodified Ctrl+Backquote outside IME composition is a popup shortcut", () => {
  const key = { code: "Backquote", ctrlKey: true };
  assert.equal(quickTerminalKey(key), true);
  for (const change of [{ ctrlKey: false }, { altKey: true }, { shiftKey: true }, { metaKey: true },
    { code: "Quote" }, { isComposing: true }, { defaultPrevented: true }]) {
    assert.equal(quickTerminalKey({ ...key, ...change }), false);
  }
});

test("popup toggles return to the workspace or to the tray it was summoned from", () => {
  assert.equal(quickTerminalAction("toggle", false, false, false), "enter");
  assert.equal(quickTerminalAction("toggle", true, false, false), "leave");
  assert.equal(quickTerminalAction("toggle", true, true, false), "hide");
  for (const action of ["summon", "open"]) {
    assert.equal(quickTerminalAction(action, false, false, false), "enter");
    assert.equal(quickTerminalAction(action, true, false, false), "focus");
  }
  assert.equal(quickTerminalAction("workspace", true, true, false), "leave");
  assert.equal(quickTerminalAction("workspace", false, true, false), "ignore");
  assert.equal(quickTerminalAction("quit", true, true, false), "quit");
  for (const action of ["toggle", "open", "summon", "workspace", "quit"]) {
    assert.equal(quickTerminalAction(action, true, false, true), "ignore");
  }
  assert.equal(quickTerminalAction("unknown", true, false, false), "ignore");
});
