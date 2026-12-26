import assert from "node:assert/strict";
import { test } from "node:test";
import {
  noHighlights, readTerminalHighlights, saveTerminalHighlights, validHighlightPattern,
} from "../src/terminalHighlightSettings.ts";

const settings = { errors: true, warnings: false, rules: [
  { pattern: "시작\\s+\\d+", color: "blue", ignoreCase: false },
] };

test("check syntax without running expressions against the output", () => {
  for (const pattern of ["a", "(a+)+$", "\\p{Letter}", "🚀".repeat(128), "  "]) {
    assert.equal(validHighlightPattern(pattern), true);
  }
  for (const pattern of ["", "\u202e", "bad\nline", "(", "[z-a]", "a".repeat(257), "\udc00"]) {
    assert.equal(validHighlightPattern(pattern), false);
  }
});

test("highlighting is opt-in and stores only validated fields, clearing disabled rules", () => {
  let stored = null;
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
    getItem: () => stored, setItem: (_, value) => { stored = value; }, removeItem: () => { stored = null; },
  }});
  assert.deepEqual(readTerminalHighlights(), noHighlights);
  assert.ok(saveTerminalHighlights({ ...settings, output: "private", rules: [{ ...settings.rules[0], row: "private" }] }));
  assert.deepEqual(JSON.parse(stored), settings);
  assert.deepEqual(readTerminalHighlights(), settings);
  for (const bad of [
    { errors: 1 }, { warnings: null }, { rules: Array(9).fill(settings.rules[0]) }, { rules: [null] },
    { rules: [{ ...settings.rules[0], color: "constructor" }] },
    { rules: [{ ...settings.rules[0], pattern: "[" }] },
    { rules: [{ ...settings.rules[0], ignoreCase: 1 }] },
  ]) {
    assert.equal(saveTerminalHighlights({ ...settings, ...bad }), false);
    assert.deepEqual(readTerminalHighlights(), settings);
  }
  assert.ok(saveTerminalHighlights(noHighlights));
  assert.equal(stored, null);
  stored = "{";
  assert.deepEqual(readTerminalHighlights(), noHighlights);
  Object.defineProperty(globalThis, "localStorage", { configurable: true, get() { throw Error(); } });
  assert.deepEqual(readTerminalHighlights(), noHighlights);
  assert.equal(saveTerminalHighlights(settings), false);
});
