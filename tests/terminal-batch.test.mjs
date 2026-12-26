import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";

const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL?.endsWith("/src/terminalBatch.ts") && specifier === "./terminalBroadcast" ||
        context.parentURL?.endsWith("/src/terminalBroadcast.ts") && specifier === "./terminalHistory") {
      return next(specifier + ".ts", context);
    }
    return next(specifier, context);
  },
});
const { prepareBroadcast, sendBroadcast } = await import("../src/terminalBroadcast.ts");
const { prepareSshBatch, takeBatchRequest } = await import("../src/terminalBatch.ts");
hooks.deregister();

function tab(id, properties = {}) {
  return {
    id, label: "SSH " + id, endpoint: "user@" + id + ":22", environment: "DEV",
    encoding: "UTF-8", available: true, privileged: false, nativeSsh: true, ...properties,
  };
}
const ids = ["a", "b"];
const live = ids.map(id => tab(id));
const command = "echo don't-retry";

test("a batch is a distinct one-shot review of native SSH tabs and sends no interactive input", async () => {
  const plan = prepareSshBatch(live, ids, command, 30);
  const sends = [];
  const ports = new Map(ids.map(id => [id, { check: () => null, send: async value => sends.push(value) }]));
  assert.ok((await sendBroadcast(plan, live, ports, "")).every(result => result.status === "skipped"));
  assert.deepEqual(sends, []);
  const request = takeBatchRequest(plan, live, "", "run");
  assert.deepEqual(request, {
    run_id: "run", command, timeout_seconds: 30, confirmation: "",
    targets: ids.map(id => ({ id, endpoint: "user@" + id + ":22", environment: "DEV", encoding: "utf-8" })),
  });
  for (const invalid of [plan, { ...plan }, prepareBroadcast(live, ids, command, true)]) {
    assert.throws(() => takeBatchRequest(invalid, live, "", "again"));
  }
});

test("batch review rejects unavailable sessions, duplicates, secret-like values and invalid limits", () => {
  for (const invalid of [0, 301, NaN, 0.5, Infinity]) {
    assert.throws(() => prepareSshBatch(live, ids, command, invalid));
  }
  for (const text of [" ", "cmd\rnext", "cmd\nnext", "echo password=private", "한".repeat(1366)]) {
    assert.throws(() => prepareSshBatch(live, ids, text, 10));
  }
  for (const change of [{ nativeSsh: false }, { available: false }]) {
    assert.throws(() => prepareSshBatch([live[0], tab("b", change)], ids, command, 10));
  }
  for (const selected of [["a"], ["a", "a"], ["b", "missing"]]) {
    assert.throws(() => prepareSshBatch(live, selected, command, 10));
  }
  const many = Array.from({ length: 33 }, (_, i) => tab(String(i)));
  assert.throws(() => prepareSshBatch(many, many.map(t => t.id), command, 10));
  assert.equal(prepareSshBatch(many, many.slice(1).map(t => t.id), command, 1).targets.length, 32);
});

test("a changed review blocks every tab, and restoring the old target cannot revive that review", () => {
  for (const change of [
    { nativeSsh: false }, { available: false }, { environment: "PROD" }, { label: "renamed" },
    { endpoint: "user@new-host:22" }, { privileged: true }, { encoding: "Windows-949" },
  ]) {
    const plan = prepareSshBatch(live, ids, command, 300);
    assert.throws(() => takeBatchRequest(plan, [live[0], tab("b", change)], "", "run"));
    assert.throws(() => takeBatchRequest(plan, live, "", "run"));
  }
});

test("administrator and production confirmations are exact and use the intended legacy codec per tab", () => {
  for (const production of [true, false]) {
    const targets = [tab("a", { endpoint: "root@[::1]:22", encoding: "Windows-949" }),
      tab("b", { environment: production ? "PROD" : "DEV", encoding: "Windows-1252" })];
    const plan = prepareSshBatch(targets, ids, "echo €", 8);
    const word = production ? "PROD" : "ADMIN";
    for (const wrong of ["", word.toLowerCase(), word + " ", production ? "ADMIN" : "PROD"]) {
      assert.throws(() => takeBatchRequest(plan, targets, wrong, "run"));
    }
    const request = takeBatchRequest(plan, targets, word, "run");
    assert.deepEqual(request.targets.map(target => target.encoding), ["windows-949", "windows-1252"]);
    assert.equal(request.confirmation, word);
    assert.equal(request.command, "echo €");
  }
});
