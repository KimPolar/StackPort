import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  defaultTerminalAppearance as defaults, readTerminalAppearance, saveTerminalAppearance,
  terminalFontFamily, terminalPalette, terminalLigatureRanges,
} from "../src/terminalAppearance.ts";

const key = "stackport.terminal.appearance.v1";

test("ligatures keep operator boundaries after wide characters and surrogate pairs", () => {
  const line = "한글🎨 => x !== 0 && a === b -> ...";
  assert.deepEqual(terminalLigatureRanges(line).map(([start, end]) => line.slice(start, end)),
    ["=>", "!==", "&&", "===", "->", "..."]);
  assert.deepEqual(terminalLigatureRanges("C:\\Users\\me> echo hello"), []);
});

function useStorage(t, descriptor) {
  const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", { configurable: true, ...descriptor });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, "localStorage", original);
    else delete globalThis.localStorage;
  });
}

test("missing or unreadable preferences preserve the prior terminal defaults", t => {
  let raw;
  useStorage(t, { value: { getItem: () => raw } });
  assert.deepEqual(defaults, {
    palette: "auto", font: "consolas", fontSize: 14, lineHeight: 1,
    cursorStyle: "block", cursorBlink: false, scrollback: 10000, visualBell: true, ligatures: false,
  });
  for (raw of [null, "{", "null", "1", '"forest"', "[]"]) {
    assert.deepEqual(readTerminalAppearance(), defaults);
  }
});

test("blocked local storage cannot prevent opening or configuring the terminal", t => {
  useStorage(t, { get() { throw new Error("storage disabled"); } });
  assert.deepEqual(readTerminalAppearance(), defaults);
  assert.equal(saveTerminalAppearance(defaults), false);
});

test("a failed write leaves the last persisted settings available", t => {
  useStorage(t, { value: {
    getItem: () => '{"palette":"forest"}',
    setItem() { throw new Error("quota exceeded"); },
  } });
  assert.equal(saveTerminalAppearance(defaults), false);
  assert.deepEqual(readTerminalAppearance(), { ...defaults, palette: "forest" });
});

test("read validates individual fields without coercion or inherited palette names", t => {
  const raw = JSON.stringify({
    palette: "__proto__", font: "constructor", fontSize: "20", lineHeight: 1.26, scrollback: 145.9,
    cursorStyle: "bar", cursorBlink: 1, visualBell: "false", ligatures: true, unknown: 1,
  });
  useStorage(t, { value: { getItem: () => raw } });
  assert.deepEqual(readTerminalAppearance(), {
    ...defaults, lineHeight: 1.3, scrollback: 146, cursorStyle: "bar", ligatures: true,
  });
});

test("save and read agree on limits, rounding and explicit settings", t => {
  const store = new Map();
  useStorage(t, { value: { getItem: k => store.get(k), setItem: (k, v) => store.set(k, v) } });
  const settings = {
    ...defaults, palette: "midnight", font: "cascadia", cursorStyle: "underline",
    cursorBlink: true, visualBell: false, ligatures: true,
  };
  for (const [input, expected] of [
    [[1, 0.8, -1], [10, 1, 100]],
    [[40, 4, 500000], [28, 1.8, 100000]],
    [[16.7, 1.14, 1200.3], [17, 1.1, 1200]],
    [[NaN, Infinity, -Infinity], [14, 1, 10000]],
  ]) {
    const [fontSize, lineHeight, scrollback] = input;
    assert.equal(saveTerminalAppearance({ ...settings, fontSize, lineHeight, scrollback, extra: "ignore" }), true);
    const normalized = { ...settings, fontSize: expected[0], lineHeight: expected[1], scrollback: expected[2] };
    assert.deepEqual(JSON.parse(store.get(key)), normalized);
    assert.deepEqual(readTerminalAppearance(), normalized);
  }
});

test("automatic colors match the light and dark terminal CSS tokens", () => {
  const css = readFileSync(new URL("../src/theme.css", import.meta.url), "utf8");
  for (const [scheme, palette, selector] of [
    ["light", "paper", ":root {"], ["dark", "forest", ':root[data-color-scheme="dark"] {'],
  ]) {
    const block = css.split(selector)[1].split("}")[0];
    const tokens = Object.fromEntries(Array.from(block.matchAll(/--terminal-(\w+):\s*(#[0-9a-f]+);/gi), m => [m[1], m[2]]));
    const theme = terminalPalette("auto", scheme);
    assert.deepEqual(theme, terminalPalette(palette, scheme));
    assert.equal(theme.background, tokens.background);
    assert.equal(theme.foreground, tokens.foreground);
    assert.equal(theme.cursor, tokens.cursor);
    assert.equal(theme.selectionBackground, tokens.selection);
  }
  assert.equal(terminalPalette("paper", "light").red, "#993e36");
  assert.equal(terminalPalette("forest", "dark").brightGreen, "#8ae234");
});

test("fixed palettes provide opaque colors and stay independent of the app theme", () => {
  for (const name of ["paper", "forest", "midnight", "contrast"]) {
    const colors = terminalPalette(name, "light");
    assert.deepEqual(colors, terminalPalette(name, "dark"));
    assert.equal(colors.cursorAccent, colors.background);
    assert.notEqual(colors.cursor, colors.background);
    for (const hex of Object.values(colors)) assert.match(hex, /^#[0-9a-f]{6}$/i);
  }
  assert.equal(terminalPalette("contrast", "dark").background, "#000000");
});

test("font families preserve the existing default and prefer Cascadia Code over Mono", () => {
  assert.equal(terminalFontFamily("consolas"), 'Consolas, "Cascadia Code", monospace');
  assert.match(terminalFontFamily("cascadia"), /^"Cascadia Code", "Cascadia Mono", .*monospace$/);
  assert.match(terminalFontFamily("courier"), /^"Courier New", .*monospace$/);
  assert.match(terminalFontFamily("system"), /monospace$/);
});
