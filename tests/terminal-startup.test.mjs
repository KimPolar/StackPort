import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";

const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "./terminalHistory" && context.parentURL?.endsWith("/src/terminalStartup.ts")) {
      return next(specifier + ".ts", context);
    }
    return next(specifier, context);
  },
});
const { prepareStartup, takeStartup, canCloseStartup } = await import("../src/terminalStartup.ts");
hooks.deregister();

const input = { shell: "cmd", command: 'echo "한글 & space"  ', keepTab: true };

test("startup review keeps exact shell text and can be consumed only once", () => {
  const draft = { ...input, extra: "ignored" };
  const plan = prepareStartup(draft);
  draft.command = "echo changed";
  assert.deepEqual(plan, input);
  assert.ok(Object.isFrozen(plan));
  assert.throws(() => takeStartup({ ...plan }));
  assert.deepEqual(takeStartup(plan), { shell: input.shell, command: input.command, rows: 24, cols: 80 });
  assert.throws(() => takeStartup(plan));
});

test("a startup request cannot redirect to SSH, supply multiline input or expose rejected secrets", () => {
  for (const invalid of [
    { shell: "ssh" }, { keepTab: 1 }, { command: undefined }, { command: "" }, { command: " echo test" },
    { command: "echo one\necho two" }, { command: "echo one\r" }, { command: "echo \x00" },
    { command: "echo \u202etest" }, { command: "echo \ud800" }, { command: "echo TOKEN=PRIVATE" },
    { command: "7z x input.7z -pPRIVATE" }, { command: "echo " + "값".repeat(1364) },
  ]) {
    assert.throws(() => prepareStartup({ ...input, ...invalid }), e => !String(e).includes("PRIVATE"));
    assert.equal(RegExp.input, "");
  }
  const exact = "echo " + "값".repeat(1363) + ".";
  assert.equal(Buffer.byteLength(exact), 4095);
  assert.equal(prepareStartup({ shell: "powershell", command: exact, keepTab: false }).command, exact);
});

test("auto close requires explicit opt-in and an unpinned tab with known success", () => {
  const ok = { code: 0, error: null };
  assert.equal(canCloseStartup("closeOnSuccess", false, ok, false), true);
  for (const policy of [undefined, "keep"]) assert.equal(canCloseStartup(policy, false, ok, false), false);
  assert.equal(canCloseStartup("closeOnSuccess", true, ok, false), false);
  assert.equal(canCloseStartup("closeOnSuccess", false, ok, true), false);
  for (const exit of [{ code: 7, error: null }, { code: null, error: null }, { code: 0, error: "unknown" }]) {
    assert.equal(canCloseStartup("closeOnSuccess", false, exit, false), false);
  }
});
