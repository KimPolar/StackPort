import assert from "node:assert/strict";
import { test } from "node:test";
import { readTerminalOutputDirectory, saveTerminalOutputDirectory, terminalOutputPath } from "../src/terminalOutputPath.ts";

const openedAt = new Date("2026-12-26T17:12:34.005Z");

function storage(t, descriptor) {
  const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", { configurable: true, ...descriptor });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, "localStorage", original);
    else delete globalThis.localStorage;
  });
}

test("terminal exports use the chosen folder, stable UTC time and format-specific filenames", () => {
  const folder = "D:\\내 문서\\기록";
  for (const extension of ["txt", "ansi", "log"]) {
    const expected = folder + "\\stackport-terminal-20261226T171234005Z." + extension;
    assert.equal(terminalOutputPath(folder, extension, openedAt), expected);
    assert.equal(terminalOutputPath(folder + "\\", extension, openedAt), expected);
    assert.notEqual(terminalOutputPath(folder, extension, new Date(+openedAt + 1)), expected);
  }
  const name = "stackport-session-20261226T171234005Z.zip";
  for (const prefix of ["E:\\", "D:/folder/", "\\\\files\\share\\", "/", "/mnt/stack/"]) {
    assert.equal(terminalOutputPath(prefix, "zip", openedAt), prefix + name);
  }
});

test("invalid or unavailable preferences do not supply a save path", t => {
  let raw;
  storage(t, { value: { getItem: () => raw } });
  for (raw of [null, "", "relative", "C:", "C:relative", "\\\\server", "\\\\.\\pipe", "C:\\bad\nname", "C:\\a\0b"]) {
    assert.equal(readTerminalOutputDirectory(), "");
    assert.equal(terminalOutputPath(raw, "log", openedAt), "");
  }
  storage(t, { get() { throw new Error("storage disabled"); } });
  assert.equal(readTerminalOutputDirectory(), "");
  assert.equal(saveTerminalOutputDirectory("C:\\logs"), false);
  assert.equal(saveTerminalOutputDirectory(""), false);
});

test("an explicit choice persists only the directory and clearing removes it", t => {
  const entries = new Map();
  storage(t, { value: {
    setItem: (key, value) => entries.set(key, value),
    getItem: key => entries.get(key) ?? null,
    removeItem: key => entries.delete(key),
  } });
  const folder = "D:\\내 폴더";
  assert.equal(saveTerminalOutputDirectory(folder), true);
  assert.equal(saveTerminalOutputDirectory("invalid"), false);
  assert.equal(readTerminalOutputDirectory(), folder);
  terminalOutputPath("D:\\다른 폴더", "txt", openedAt);
  assert.deepEqual([...entries.values()], [folder]);
  assert.equal(saveTerminalOutputDirectory(""), true);
  assert.equal(entries.size, 0);
  assert.equal(readTerminalOutputDirectory(), "");
});
