import assert from "node:assert/strict";
import { createRequire, registerHooks } from "node:module";
import { test } from "node:test";

const { Terminal } = createRequire(import.meta.url)("@xterm/xterm");
const hooks = registerHooks({ resolve(specifier, context, next) {
  if (context.parentURL?.endsWith("/src/terminalHighlights.ts") && specifier === "./terminalBufferLine") {
    return next(specifier + ".ts", context);
  }
  return next(specifier, context);
} });
const { attachTerminalHighlights } = await import("../src/terminalHighlights.ts");
hooks.deregister();

let onmessage, response;
globalThis.self = {
  addEventListener(type, handler) { if (type === "message") onmessage = handler; },
  postMessage(reply) { response = reply; },
};
await import("../src/terminalHighlights.worker.ts");
const off = { errors: false, warnings: false, rules: [] };
const presets = { errors: true, warnings: true, rules: [] };
const rule = (pattern, color = "blue", ignoreCase = false) => ({ pattern, color, ignoreCase });
function highlight(settings, ...lines) {
  response = undefined;
  onmessage({ data: { settings, lines } });
  return response;
}

test("matches English labels and Korean diagnostics, toggled independently", () => {
  const lines = ["error ERROR fatal fail Failed FAILURE Exception 오류가 실패 예외", "warning WARN 경고 주의", "warned terror"];
  function hits(settings) {
    return highlight(settings, ...lines).matches.map(({ line, start, end, color }) => [lines[line].slice(start, end), color]);
  }
  const errors = ["error", "ERROR", "fatal", "fail", "Failed", "FAILURE", "Exception", "오류", "실패", "예외"].map(x => [x, "red"]);
  const warnings = ["warning", "WARN", "경고", "주의"].map(x => [x, "amber"]);
  assert.deepEqual(hits({ ...off, errors: true }), errors);
  assert.deepEqual(hits({ ...off, warnings: true }), warnings);
  assert.deepEqual(hits(presets), [...errors, ...warnings]);
  assert.deepEqual(hits(off), []);
});

test("earlier rules take precedence over later rules and presets using Unicode offsets", () => {
  const rules = [rule("ror", "purple", true), rule("ERR", "green"), rule("(?=.)")];
  assert.deepEqual(highlight({ ...presets, rules }, "😃ERROR error", "경고").matches, [
    { line: 0, start: 2, end: 4, color: "green" },
    { line: 0, start: 4, end: 7, color: "purple" },
    { line: 0, start: 8, end: 10, color: "red" },
    { line: 0, start: 10, end: 13, color: "purple" },
    { line: 1, start: 0, end: 2, color: "amber" },
  ]);
});

test("coalesces adjacent hits, caps output and redacts malformed patterns", () => {
  assert.deepEqual(highlight({ ...off, rules: [rule(".")] }, "a".repeat(16_384)).matches,
    [{ line: 0, start: 0, end: 16_384, color: "blue" }]);
  assert.equal(highlight({ ...off, rules: [rule("a")] }, "a ".repeat(3000)).matches.length, 500);
  const bad = highlight({ ...off, rules: [rule("PRIVATE_RULE[")] }, "PRIVATE_OUTPUT");
  assert.match(bad.error, /강조/);
  assert.doesNotMatch(bad.error, /PRIVATE/);
});

// Run the real xterm buffer, marker lifecycle and worker handler. Only the
// browser task queues are manual so stale results and timeouts are deterministic.
function fixture(t, cols = 10, rows = 4) {
  const terminal = new Terminal({ cols, rows, allowProposedApi: true });
  const workers = [], errors = [], timers = new Map(), decorations = [];
  const register = terminal.registerDecoration.bind(terminal);
  terminal.registerDecoration = options => {
    const decoration = register(options);
    decorations.push({ options, decoration });
    return decoration;
  };
  globalThis.window = {
    setTimeout(fn, ms) { timers.set(fn, ms); return fn; },
    clearTimeout(fn) { timers.delete(fn); },
  };
  globalThis.Worker = class {
    constructor() { workers.push(this); }
    postMessage(data) { this.data = data; }
    reply() { this.onmessage({ data: highlight(this.data.settings, ...this.data.lines) }); }
    terminate() { this.terminated = true; }
  };
  const runtime = attachTerminalHighlights(terminal, message => errors.push(message));
  t.after(() => {
    runtime.dispose();
    terminal.dispose();
    delete globalThis.Worker;
    delete globalThis.window;
  });
  return {
    workers, terminal, errors, timers, runtime,
    write: data => new Promise(done => terminal.write(data, done)),
    tick(ms = 75) {
      const fn = [...timers.keys()].find(fn => timers.get(fn) === ms);
      assert.ok(fn, "Expected timer for " + ms + " ms");
      timers.delete(fn);
      fn();
      return workers.at(-1);
    },
    ranges: () => decorations.filter(({ decoration }) => !decoration.isDisposed)
      .map(({ options }) => [options.marker.line, options.x, options.width, options.backgroundColor]),
  };
}

test("wraps across Korean wide cells, preserves unrelated markers and skips concealed text", async t => {
  const f = fixture(t);
  await f.write("12345678오류\r\n\x1b[8mERROR\x1b[0m");
  const unrelated = f.terminal.registerMarker();
  assert.equal(f.timers.size, 0);
  f.runtime.update(presets);
  const engine = f.tick();
  assert.deepEqual(engine.data.lines, ["12345678오류"]);
  engine.reply();
  assert.deepEqual(f.ranges(), [[0, 8, 2, "#f9b4b0"], [1, 0, 2, "#f9b4b0"]]);
  f.runtime.update(off);
  assert.equal(engine.terminated, true);
  assert.deepEqual(f.ranges(), []);
  assert.equal(f.terminal.markers.length, 1);
  assert.equal(unrelated.isDisposed, false);
});

test("rechecks changed output before painting and clears alternate-screen and disposed tabs", async t => {
  const f = fixture(t);
  await f.write("ERROR");
  f.runtime.update(presets);
  const engine = f.tick();
  await f.write("\rWARN ");
  engine.reply();
  assert.deepEqual(f.ranges(), []);
  f.tick().reply();
  assert.equal(f.workers.length, 1);
  assert.deepEqual(f.ranges(), [[0, 0, 4, "#ffdb8c"]]);
  await f.write("\x1b[?1049h");
  assert.deepEqual(f.ranges(), []);
  assert.equal(engine.terminated, true);
  f.tick();
  assert.equal(f.workers.length, 1);
  await f.write("\x1b[?1049l");
  f.tick().reply();
  assert.deepEqual(f.ranges(), [[0, 0, 4, "#ffdb8c"]]);
  f.runtime.dispose();
  await f.write("WARN");
  assert.equal(f.timers.size, 0);
  assert.equal(f.terminal.markers.length, 0);
});

test("limits scans to the current viewport and revisits scrollback on scroll", async t => {
  const f = fixture(t, 10, 2);
  await f.write("ERROR\r\nok\r\nwarning");
  f.runtime.update(presets);
  const engine = f.tick();
  assert.deepEqual(engine.data.lines, ["ok", "warning"]);
  engine.reply();
  assert.deepEqual(f.ranges(), [[2, 0, 7, "#ffdb8c"]]);
  f.terminal.scrollToTop();
  f.tick().reply();
  assert.deepEqual(f.ranges(), [[0, 0, 5, "#f9b4b0"]]);
});

test("only the visible half of a wrapped match is painted until a resize reflows the row", async t => {
  const f = fixture(t, 10, 2);
  await f.write("12345678오류\r\nok");
  f.runtime.update(presets);
  f.tick().reply();
  assert.deepEqual(f.ranges(), [[1, 0, 2, "#f9b4b0"]]);
  f.terminal.resize(14, 3);
  f.tick().reply();
  assert.deepEqual(f.ranges(), [[0, 8, 4, "#f9b4b0"]]);
});

test("a timed-out worker stops, ignores late responses, and requires explicit reactivation", async t => {
  const f = fixture(t);
  await f.write("ERROR");
  f.runtime.update(presets);
  const engine = f.tick();
  await f.write(" more");
  assert.equal(f.timers.size, 1);
  f.tick(1500);
  assert.equal(engine.terminated, true);
  assert.match(f.errors[0], /1\.5초/);
  await f.write(" output");
  assert.equal(f.timers.size, 0);
  f.runtime.update(presets);
  const retry = f.tick();
  engine.reply();
  assert.deepEqual(f.ranges(), []);
  retry.reply();
  assert.equal(f.ranges().length, 1);
});
