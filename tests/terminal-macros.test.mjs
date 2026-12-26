import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";

const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (/\/src\/terminal(?:MacroPort|Macros|Broadcast)\.ts$/.test(context.parentURL) &&
        /^\.\/terminal(?:Macros|Broadcast|History|Snippets)$/.test(specifier)) {
      return next(specifier + ".ts", context);
    }
    return next(specifier, context);
  },
});
const { macroParameters, playMacro, prepareMacro, recordedCommand, validateMacro } = await import("../src/terminalMacros.ts");
const { inspectMacroOutput } = await import("../src/terminalMacroPort.ts");
hooks.deregister();

function command(text, waitFor = "", timeoutSeconds = 10) {
  return { kind: "command", text, waitFor, timeoutSeconds };
}
const clear = { kind: "key", key: "Ctrl+L", timeoutSeconds: 1 };
function macro(...steps) {
  return { id: "m", revision: 5, name: "상태 확인", shell: "posix", steps };
}
function tab(properties = {}) {
  return {
    id: "a", shell: "posix", label: "SSH a", endpoint: "user@host:22", environment: "DEV",
    encoding: "UTF-8", privileged: false, available: true, ...properties,
  };
}

function playback(properties = {}) {
  const saved = macro(command("echo {{값}}", "WAIT_PRIVATE"), clear, command("echo 한글"));
  const state = {
    target: tab(properties), controller: new AbortController(), writes: [], logs: [], checked: [],
    current: async () => true,
    port: { play: async step => { state.writes.push(step); } },
  };
  const plan = prepareMacro(saved, state.target, { 값: "INPUT_PRIVATE" });
  function run(word = plan.required, review = plan) {
    return playMacro(review, word, state.controller.signal, entry => state.logs.push(entry),
      () => state.target, () => state.port, async item => {
        state.checked.push(item);
        return state.current(item);
      });
  }
  return Object.assign(state, { saved, plan, run });
}

function safeError(error) {
  assert.match(error.message, /[가-힣]/);
  assert.doesNotMatch(error.message, /PRIVATE/);
  return true;
}

test("recording omits hidden input, private commands and literal template syntax", () => {
  assert.deepEqual(recordedCommand("echo 한글  ", false), command("echo 한글  "));
  assert.equal(recordedCommand("echo visible", true), null);
  for (const text of [
    "", " ", " pwd", "echo {{변수}}", "echo {{", "echo }}", "echo\nnext", "a\tb", "a\u202eb",
    "한".repeat(1366), "echo password=PRIVATE", "mysql -pPRIVATE", "curl https://user:PRIVATE@host",
  ]) assert.equal(recordedCommand(text, false), null);
});

test("validate definitions, step counts, wait text, timeouts and selected shell before review", () => {
  const limit = "한".repeat(1365);
  const valid = macro(command(limit, "   ", 300), ...Array(255).fill(clear));
  assert.equal(validateMacro(valid).steps[0].waitFor, "   ");
  for (const invalid of [
    macro(), macro(...Array(257).fill(clear)), macro({ ...clear, key: "Enter" }),
    macro(command("pwd", "", 1.5)), macro(command("pwd", "", 0)), macro({ ...clear, timeoutSeconds: 301 }),
    macro(command("pwd", limit + "x")), macro(command("pwd", "\x1b")), macro(command("pwd", "password=PRIVATE")),
    macro(command("pwd\nnext")), macro(command(limit + "x")), macro(command("curl -u user:PRIVATE host")),
    { ...valid, name: "" }, { ...valid, name: "한".repeat(81) }, { ...valid, revision: 0 }, { ...valid, id: "" },
  ]) assert.throws(() => prepareMacro(invalid, tab(), {}), safeError);
  for (const change of [{ shell: "cmd" }, { available: false }, { id: "" }]) {
    assert.throws(() => prepareMacro(valid, tab(change), {}), safeError);
  }
});

test("variables share defaults across steps, preserve templates and quote once for the selected shell", () => {
  const saved = macro(command("echo {{이름}} {{개수=2}}"), clear, command("tool --name={{이름}} {{개수=2}}"));
  assert.deepEqual(macroParameters(saved), [{ name: "이름" }, { name: "개수", defaultValue: "2" }]);
  for (const [shell, quoted] of [["posix", "'한 글'"], ["powershell", "'한 글'"], ["cmd", '"한 글"']]) {
    const plan = prepareMacro({ ...saved, shell }, tab({ shell }), { 이름: "한 글" });
    assert.deepEqual(plan.steps, [command("echo " + quoted + " 2"), clear, command("tool --name=" + quoted + " 2")]);
    assert.deepEqual(plan.macro.steps, saved.steps);
  }
  for (const item of [
    macro(command("echo {{x}}"), command("echo {{x=1}}")),
    macro(command("echo {{token}}")), macro(command("tool --password={{x}}")),
  ]) assert.throws(() => validateMacro(item), safeError);
  for (const values of [{}, { 이름: "x\ry" }, { 이름: "password=PRIVATE" }, { 이름: "한".repeat(1365) }]) {
    assert.throws(() => prepareMacro(saved, tab(), values), safeError);
  }
});

test("only one play of the immutable reviewed plan can proceed, including concurrent attempts", async () => {
  const p = playback();
  p.saved.steps[0].text = "changed";
  for (const item of [p.plan, p.plan.target, p.plan.steps, p.plan.steps[0], p.plan.macro, p.plan.macro.steps, p.plan.macro.steps[0]]) {
    assert.ok(Object.isFrozen(item));
  }
  await assert.rejects(p.run("", { ...p.plan }), safeError);
  const first = p.run();
  await assert.rejects(p.run(), safeError);
  await first;
  await assert.rejects(p.run(), safeError);
  assert.deepEqual(p.writes, [command("echo INPUT_PRIVATE", "WAIT_PRIVATE"), clear, command("echo 한글")]);
  assert.deepEqual(p.checked, Array(3).fill(macro(command("echo {{값}}", "WAIT_PRIVATE"), clear, command("echo 한글"))));
  assert.deepEqual(p.logs.map(e => [e.index, e.status]), [
    [0, "running"], [0, "done"], [1, "running"], [1, "done"], [2, "running"], [2, "done"],
  ]);
  assert.ok(p.logs.every(e => Number.isInteger(e.elapsedMs) && e.elapsedMs >= 0));
  assert.doesNotMatch(JSON.stringify(p.logs), /PRIVATE|echo|Ctrl\+L/);
});

test("PROD takes priority over administrator confirmation and a rejected review is consumed", async () => {
  for (const [properties, word] of [
    [{ endpoint: "root@[::1]:22" }, "ADMIN"], [{ privileged: true }, "ADMIN"],
    [{ environment: "PROD", privileged: true }, "PROD"],
  ]) {
    for (const wrong of ["", word.toLowerCase(), word + " ", word === "ADMIN" ? "PROD" : "ADMIN"]) {
      const p = playback(properties);
      assert.equal(p.plan.required, word);
      await assert.rejects(p.run(wrong), safeError);
      await assert.rejects(p.run(word), safeError);
      assert.deepEqual(p.writes, []);
    }
    const p = playback(properties);
    await p.run(word);
    assert.equal(p.writes.length, 3);
  }
});

test("revalidate target and port after awaiting the saved macro, including between writes", async () => {
  for (const change of [
    { id: "b" }, { label: "new" }, { environment: "PROD" }, { endpoint: "user@other:22" },
    { privileged: true }, { encoding: "Windows-949" }, { shell: "powershell" }, { available: false }, null, "port",
  ]) {
    const p = playback();
    p.current = async () => {
      if (p.checked.length === 2) {
        if (change === "port") p.port = { ...p.port };
        else p.target = change && tab(change);
      }
      return true;
    };
    await assert.rejects(p.run(), safeError);
    assert.equal(p.writes.length, 1);
    assert.equal(p.logs.at(-1).status, "failed");
  }
});

test("a stale or deleted macro stops playback before the affected step", async () => {
  for (const index of [0, 1, 2]) {
    const p = playback();
    p.current = async () => p.checked.length <= index;
    await assert.rejects(p.run(), /변경.*삭제/);
    assert.deepEqual(p.writes, p.plan.steps.slice(0, index));
    assert.equal(p.logs.at(-1).index, index);
    assert.equal(p.logs.at(-1).status, "failed");
    assert.doesNotMatch(JSON.stringify(p.logs), /PRIVATE/);
  }
});

test("native and storage failures never echo input or raw errors and never retry", async () => {
  for (const where of ["storage", "play"]) {
    const p = playback();
    const fail = async () => { throw new Error("NATIVE_PRIVATE: echo INPUT_PRIVATE"); };
    if (where === "storage") p.current = fail;
    else p.port.play = async step => { p.writes.push(step); await fail(); };
    await assert.rejects(p.run(), safeError);
    await assert.rejects(p.run(), safeError);
    assert.equal(p.writes.length, where === "storage" ? 0 : 1);
    assert.equal(p.logs.at(-1).status, "failed");
    assert.doesNotMatch(JSON.stringify(p.logs), /PRIVATE/);
  }
});

test("cancellation before or during a pending step prevents all later writes", async () => {
  for (const when of ["before", "lookup", "playing"]) {
    const p = playback();
    const started = Promise.withResolvers();
    const pending = Promise.withResolvers();
    if (when === "before") p.controller.abort();
    if (when === "lookup") p.current = async () => { started.resolve(); return pending.promise; };
    if (when === "playing") p.port.play = async (step, signal) => {
      p.writes.push(step);
      started.resolve(signal);
      await pending.promise;
    };
    const result = p.run();
    if (when !== "before") {
      const signal = await started.promise;
      p.controller.abort();
      if (when === "playing") assert.equal(signal.aborted, true);
      pending.resolve(true);
    }
    await assert.rejects(result, /중단/);
    assert.equal(p.writes.length, when === "playing" ? 1 : 0);
    if (when !== "before") assert.equal(p.logs.at(-1).status, "stopped");
  }
});

test("legacy encoding must accept every rendered command including CR before the first write", async () => {
  for (const mode of ["missing", "unsupported", "error", "ok"]) {
    const p = playback({ encoding: "Windows-1252" });
    const checked = [];
    if (mode !== "missing") p.port.canEncode = async value => {
      checked.push(value);
      if (checked.length === 1) return true;
      if (mode === "error") throw new Error("CODEC_PRIVATE");
      return mode === "ok";
    };
    if (mode === "ok") await p.run();
    else await assert.rejects(p.run(), safeError);
    assert.deepEqual(checked, mode === "missing" ? [] : ["echo INPUT_PRIVATE\r", "echo 한글\r"]);
    assert.equal(p.writes.length, mode === "ok" ? 3 : 0);
    assert.doesNotMatch(JSON.stringify(p.logs), /PRIVATE/);
  }
});

// A string starts a logical line. An array continues it on a soft-wrapped row.
function buffer(...rows) {
  const lines = rows.map(row => ({
    isWrapped: Array.isArray(row),
    length: String(row).length,
    getCell: n => ({
      getCode: () => String(row).charCodeAt(n),
      getWidth: () => /[가-힣]/.test(String(row)[n]) ? 2 : 1,
    }),
    translateToString: (trim, start, end) => {
      const text = String(row).slice(start, end).replaceAll("\0", " ");
      return trim ? text.trimEnd() : text;
    },
  }));
  return { baseY: 1, cursorY: rows.length - 2, getLine: n => lines[n] };
}

test("a wait excludes old output, the command echo and every row of the new prompt", () => {
  const waiting = buffer("OLD", "$ echo", [" ECHO"]);
  assert.deepEqual(inspectMacroOutput(waiting, 1, ""), { advanced: false, matched: false, failed: false });
  const done = buffer("OLD", "$ echo", [" ECHO"], "actual", "PROMPT", [" continued"]);
  for (const text of ["OLD", "echo", "ECHO", "PROMPT", "continued"]) {
    assert.deepEqual(inspectMacroOutput(done, 1, text), { advanced: true, matched: false, failed: false });
  }
  assert.equal(inspectMacroOutput(done, 1, "actual").matched, true);
  assert.equal(inspectMacroOutput(done, 1, "").matched, true);
});

test("waits match across soft wraps with real spaces, never across hard line breaks", () => {
  const rows = buffer("$ command", "첫 ", ["번"], ["째 출력"], "다음 줄", "$ ");
  assert.equal(inspectMacroOutput(rows, 0, "첫 번째 출력").matched, true);
  assert.equal(inspectMacroOutput(rows, 0, "첫번째 출력").matched, false);
  assert.equal(inspectMacroOutput(rows, 0, "출력다음").matched, false);
  const padded = buffer("$ command", "완\0", ["료"], "$ ");
  assert.equal(inspectMacroOutput(padded, 0, "완료").matched, true);
  assert.equal(inspectMacroOutput(padded, 0, "완 료").matched, false);
});

test("shell errors stop playback even when wrapped and no wait text is configured", () => {
  for (const rows of [
    buffer("$ missing", "bash: missing: command not found", "$ "),
    buffer("$ missing", "bash: missing: command", [" not found"], "$ "),
  ]) assert.equal(inspectMacroOutput(rows, 0, "").failed, true);
  const old = buffer("bash: missing: command not found", "$ echo", "ok", "$ ");
  assert.equal(inspectMacroOutput(old, 1, "").failed, false);
});

test("a failed directory change stops the next step even if the wait text appears", () => {
  for (const diagnostic of [
    "bash: cd: missing: No such file or directory", "-bash: cd: /private: Permission denied",
    "cd: no such file or directory: missing", "sh: cd: can't cd to missing",
    "지정된 경로를 찾을 수 없습니다.", "The system cannot find the path specified.",
    "Set-Location : Cannot find path 'missing' because it does not exist.",
    "Set-Location: 'missing' 경로는 존재하지 않으므로 찾을 수 없습니다.",
  ]) {
    const output = buffer("$ cd missing", diagnostic.slice(0, 9), [diagnostic.slice(9)], "READY", "$ ");
    assert.equal(inspectMacroOutput(output, 0, "READY").failed, true, diagnostic);
  }
  assert.equal(inspectMacroOutput(buffer("$ cd home", "$ "), 0, "").failed, false);
});
