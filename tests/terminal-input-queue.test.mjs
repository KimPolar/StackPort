import assert from "node:assert/strict";
import { setImmediate as settle } from "node:timers/promises";
import { test } from "node:test";
import { createTerminalInputQueue } from "../src/terminalInputQueue.ts";

test("typed input and binary mouse reports keep their order and block concurrent broadcasts", async () => {
  const first = Promise.withResolvers();
  const calls = [];
  const queue = createTerminalInputQueue(async (text, binary) => {
    calls.push([text, binary]);
    if (calls.length === 1) await first.promise;
  }, () => null, assert.fail);
  queue.enqueue("a", false);
  queue.enqueue("\xfe", true);
  assert.ok(queue.port.check());
  await assert.rejects(queue.port.send("echo hello"));
  assert.deepEqual(calls, [["a", false]]);
  first.resolve();
  await settle();
  assert.deepEqual(calls, [["a", false], ["\xfe", true]]);
  assert.match(queue.port.check(), /화면 응답/);
  await assert.rejects(queue.port.send("must not append to unrendered text"));
  queue.rendered();
  assert.equal(queue.port.check(), null);
});

test("focus, device reports and binary mouse coordinates alone never require an echo", async () => {
  const queue = createTerminalInputQueue(async () => {}, () => null, assert.fail);
  queue.enqueue("\x1b[I", false);
  queue.enqueue("\x1b[O", false);
  queue.enqueue("\x1b[5;2R", false);
  queue.enqueue("\x1b]11;rgb:0000/0000/0000\x1b\\", false);
  queue.enqueue("\x1b[8;24;80t", false);
  queue.enqueue("\xfe", true);
  await settle();
  assert.equal(queue.port.check(), null);
  queue.enqueue("\x1b[5;2Rtyped", false);
  await settle();
  assert.match(queue.port.check(), /화면 응답/);
});

test("a broadcast starts immediately, keeps following keys behind it and waits for a rendered response", async () => {
  const sent = Promise.withResolvers();
  const calls = [];
  const queue = createTerminalInputQueue(async (text, binary) => {
    calls.push([text, binary]);
    if (calls.length === 1) await sent.promise;
  }, () => null, assert.fail);
  const sending = queue.port.send("echo hello");
  assert.deepEqual(calls, [["echo hello", false]]);
  queue.enqueue("!", false);
  await assert.rejects(queue.port.send("echo again"));
  assert.equal(calls.length, 1);
  sent.resolve();
  await sending;
  await settle();
  assert.deepEqual(calls, [["echo hello", false], ["!", false]]);
  await assert.rejects(queue.port.send("again"));
  queue.rendered();
  assert.equal(queue.port.check(), null);
});

test("a response rendered before the IPC acknowledgement still counts and cannot unlock an in-flight write", async () => {
  const sent = Promise.withResolvers();
  const queue = createTerminalInputQueue(() => sent.promise, () => null, assert.fail);
  const sending = queue.port.send("date\r");
  queue.rendered();
  assert.ok(queue.port.check());
  sent.resolve();
  await sending;
  assert.equal(queue.port.check(), null);
});

test("port rechecks session state, propagates only its own failures and does not poison the typing queue", async () => {
  let reason = null;
  const calls = [];
  const errors = [];
  let rolledBack = false;
  const queue = createTerminalInputQueue(async (text, _, rejected) => {
    calls.push(text);
    if (text === "ok") return;
    rejected?.();
    throw new Error(text);
  }, () => reason, error => errors.push(error.message));
  assert.equal(queue.port.check(), null);
  reason = "닫는 중";
  await assert.rejects(queue.port.send("no"), /닫는 중/);
  reason = null;
  await assert.rejects(queue.port.send("unencodable"), /unencodable/);
  assert.equal(queue.port.check(), null);
  queue.enqueue("paste", false, () => { rolledBack = true; });
  queue.enqueue("ok", false);
  await settle();
  assert.equal(rolledBack, true);
  assert.deepEqual(errors, ["paste"]);
  assert.deepEqual(calls, ["unencodable", "paste", "ok"]);
});
