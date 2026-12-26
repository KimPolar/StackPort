import assert from "node:assert/strict";
import { test } from "node:test";
import { createTerminalMirror, windowToken } from "../src/terminalMirror.ts";

function fixture() {
  const frames = [], boundaries = [];
  let index = 0;
  const mirror = createTerminalMirror(fn => boundaries.push(fn),
    () => ({ type: "screen", text: String(++index), rows: 25, cols: 80 }), frame => frames.push(frame));
  mirror.start();
  return { mirror, frames, boundaries };
}

test("only accept the exact opaque terminal window fragment", () => {
  const token = "abcde012".repeat(4);
  assert.equal(windowToken("#terminal-window=" + token), token);
  for (const bad of ["", token.slice(1), token.toUpperCase(), token + "&id=x", token + "/.."]) {
    assert.equal(windowToken("#terminal-window=" + bad), undefined);
  }
});

test("initial screen is taken after pending parser work, then deltas have one ordered source", () => {
  const { mirror, frames, boundaries } = fixture();
  mirror.output("appears in snapshot");
  mirror.start();
  assert.deepEqual(frames, []);
  assert.equal(boundaries.length, 1);
  boundaries.shift()();
  const data = new Uint8Array([0xe2, 0x98, 0x85]);
  mirror.output(data);
  mirror.output("tail");
  assert.deepEqual(frames, [
    { type: "screen", text: "1", rows: 25, cols: 80 },
    { type: "output", data }, { type: "output", data: "tail" },
  ]);
});

test("a stalled view cannot grow the output queue or delay the next snapshot indefinitely", () => {
  const { mirror, frames, boundaries } = fixture();
  boundaries.shift()();
  for (let index = 0; index < 5000; index++) mirror.output("x");
  assert.equal(frames.length, 64);
  frames.forEach(() => mirror.ack());
  assert.equal(boundaries.length, 1);
  mirror.output("included");
  boundaries.shift()();
  assert.equal(frames.at(-1).text, "2");
  mirror.output(new Uint8Array(512 * 1024));
  mirror.output("dropped");
  mirror.ack();
  assert.equal(boundaries.length, 0);
  mirror.ack();
  assert.equal(boundaries.length, 1);
  mirror.close();
  boundaries.shift()();
  mirror.output("after disposal");
  assert.equal(frames.length, 66);
});
