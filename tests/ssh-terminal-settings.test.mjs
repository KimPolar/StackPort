import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createSshOutputDecoder, effectiveTerminalAppearance, readSshTerminalOverrides, saveSshTerminalOverrides,
} from "../src/sshTerminalSettings.ts";
import {
  defaultTerminalAppearance as defaults, readTerminalAppearance, saveTerminalAppearance,
} from "../src/terminalAppearance.ts";

const identity = { projectId: "project:a", profileId: "host" };

function useStorage(t, descriptor) {
  const store = new Map();
  const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const storage = {
    getItem: key => store.get(key) ?? null,
    setItem: (key, value) => store.set(key, value),
    removeItem: key => store.delete(key),
  };
  Object.defineProperty(globalThis, "localStorage", { configurable: true, ...(descriptor ?? { value: storage }) });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, "localStorage", original);
    else delete globalThis.localStorage;
  });
  return store;
}

test("only explicit SSH preferences survive global changes, including selections equal to the old defaults", t => {
  useStorage(t);
  assert.deepEqual(readSshTerminalOverrides(identity), {});
  const pinned = { palette: "auto", fontSize: 14, cursorBlink: false };
  const value = { ...pinned, encoding: "windows-949" };
  assert.equal(saveSshTerminalOverrides(identity, value), true);
  const saved = readSshTerminalOverrides(identity);
  assert.deepEqual(saved, value);
  assert.deepEqual(effectiveTerminalAppearance(defaults, saved), defaults);
  const next = Object.freeze({
    ...defaults, fontSize: 24, palette: "forest", cursorBlink: true, font: "system", visualBell: false,
  });
  assert.deepEqual(effectiveTerminalAppearance(next, saved), { ...next, ...pinned });
  assert.deepEqual(saved, value);
  assert.equal(saveSshTerminalOverrides(identity, { encoding: "windows-1252" }), true);
  assert.deepEqual(effectiveTerminalAppearance(next, readSshTerminalOverrides(identity)), next);
});

test("project and profile IDs are both significant and clearing removes only the addressed key", t => {
  const store = useStorage(t);
  const otherProject = { ...identity, projectId: "project" };
  const otherProfile = { ...identity, profileId: "a:host" };
  const similar = { projectId: "project", profileId: "a:host" };
  for (const [i, id] of [identity, otherProject, otherProfile, similar].entries()) {
    assert.equal(saveSshTerminalOverrides(id, { fontSize: 14 + i }), true);
  }
  assert.equal(store.size, 4);
  assert.equal(saveSshTerminalOverrides(identity, {}), true);
  assert.equal(store.size, 3);
  assert.deepEqual(readSshTerminalOverrides(identity), {});
  assert.deepEqual(readSshTerminalOverrides(otherProject), { fontSize: 15 });
  assert.deepEqual(readSshTerminalOverrides(otherProfile), { fontSize: 16 });
  assert.deepEqual(readSshTerminalOverrides(similar), { fontSize: 17 });
  assert.equal(saveSshTerminalOverrides({ ...identity, profileId: "" }, { fontSize: 20 }), false);
  assert.equal(store.size, 3);
});

test("write excludes credentials, inherited fields, accessors and invalid values", t => {
  const store = useStorage(t);
  const value = {
    __proto__: { font: "courier", cursorBlink: true },
    get palette() { throw new Error("accessor"); },
    fontSize: NaN, lineHeight: Infinity, scrollback: -Infinity, cursorStyle: "constructor",
    visualBell: 1, ligatures: false, encoding: "utf-8", password: "sensitive", privateKey: "secret",
    toJSON() { throw new Error("unexpected serialization"); },
  };
  assert.equal(saveSshTerminalOverrides({ ...identity, password: "sensitive" }, value), true);
  const [[key, raw]] = store;
  assert.doesNotMatch(key, /sensitive/);
  assert.deepEqual(JSON.parse(raw), { ligatures: false });
  assert.deepEqual(readSshTerminalOverrides(identity), { ligatures: false });
  assert.equal(saveSshTerminalOverrides(identity, { encoding: "utf-8", unknown: true }), true);
  assert.equal(store.size, 0);
});

test("read never promotes corrupted or incorrectly typed fields to explicit defaults", t => {
  let raw;
  useStorage(t, { value: { getItem: () => raw } });
  for (raw of [null, "{", "null", "123", '"forest"', '[{"fontSize":16}]']) {
    assert.deepEqual(readSshTerminalOverrides(identity), {});
  }
  raw = JSON.stringify({
    ["__proto__"]: { ligatures: true }, palette: "__proto__", font: "constructor", cursorStyle: "toString",
    fontSize: "18", lineHeight: null, scrollback: 145.7, cursorBlink: 1, visualBell: "false", encoding: "cp949",
  });
  assert.deepEqual(readSshTerminalOverrides(identity), { scrollback: 146 });
});

test("valid SSH appearance fields use the same limits and rounding as global preferences", t => {
  useStorage(t);
  for (const [fontSize, lineHeight, scrollback] of [[0, 0, -1], [40, 4, 500000], [16.7, 1.14, 1200.3]]) {
    const value = {
      palette: "midnight", font: "cascadia", cursorStyle: "underline", cursorBlink: true,
      visualBell: false, ligatures: true, fontSize, lineHeight, scrollback,
    };
    assert.equal(saveTerminalAppearance(value), true);
    assert.equal(saveSshTerminalOverrides(identity, value), true);
    assert.deepEqual(readSshTerminalOverrides(identity), readTerminalAppearance());
  }
});

test("blocked storage falls back safely and failed writes or deletion preserve saved preferences", t => {
  let blocked = true;
  const storage = {
    getItem: () => '{"encoding":"windows-1252"}',
    setItem() { throw new Error("quota"); },
    removeItem() { throw new Error("read-only"); },
  };
  useStorage(t, { get() {
    if (blocked) throw new Error("disabled");
    return storage;
  } });
  assert.deepEqual(readSshTerminalOverrides(identity), {});
  assert.equal(saveSshTerminalOverrides(identity, { fontSize: 19 }), false);
  blocked = false;
  assert.equal(saveSshTerminalOverrides(identity, { fontSize: 20 }), false);
  assert.equal(saveSshTerminalOverrides(identity, {}), false);
  assert.deepEqual(readSshTerminalOverrides(identity), { encoding: "windows-1252" });
});

test("CP949 output retains split Korean characters per session and flushes a truncated character once", () => {
  const decoder = createSshOutputDecoder("windows-949");
  const next = (...bytes) => decoder.decode(Uint8Array.of(...bytes), { stream: true });
  assert.equal(next(0x1b, 0x5b, 0x31, 0x6d, 0xc7), "\x1b[1m");
  const other = createSshOutputDecoder("windows-949");
  assert.equal(other.decode(Uint8Array.of(0x41)), "A");
  assert.equal(next(0xd1, 0xb1), "한");
  assert.equal(next(0xdb, 0xff, 0x0d, 0x0a), "글\ufffd\r\n");
  assert.equal(next(0xc7), "");
  assert.equal(decoder.decode(), "\ufffd");
  assert.equal(decoder.decode(), "");
});

test("Windows-1252 output decodes Western accents, smart quotes and the euro sign", () => {
  const decoder = createSshOutputDecoder("windows-1252");
  assert.equal(decoder.decode(Uint8Array.of(0x80, 0x93, 0xe9, 0x94)), "€“é”");
});
