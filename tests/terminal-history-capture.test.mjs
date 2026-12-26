import assert from "node:assert/strict";
import { test } from "node:test";
import { bindTerminalHistory, historyPromptReady } from "../src/terminalHistoryCapture.ts";

function fixture(shell = "ssh", beginCommand) {
  const handlers = new Map();
  const listen = event => callback => {
    handlers.set(event, callback);
    return { dispose() { handlers.delete(event); } };
  };
  const emit = (event, value) => handlers.get(event)?.(value);
  const records = [];
  const rows = [];
  let enabled = true;
  let marker;
  const buffer = {
    type: "normal", cursorY: 0, baseY: 0,
    getLine(i) { return rows[i]; },
  };
  const terminal = {
    cols: 110,
    modes: { mouseTrackingMode: "none" },
    buffer: { active: buffer, onBufferChange: listen("buffer") },
    onKey: listen("key"), onLineFeed: listen("feed"), onResize: listen("resize"), onWriteParsed: listen("parsed"),
    registerMarker(offset) {
      marker = { line: buffer.cursorY + offset, isDisposed: false, dispose() { this.isDisposed = true; } };
      return marker;
    },
  };
  const capture = bindTerminalHistory(terminal, {
    shell, beginCommand, active: () => true, enabled: () => enabled, record: (...values) => records.push(values),
  });
  return {
    buffer, terminal, records, emit, capture, marker: () => marker,
    enable(value) { enabled = value; },
    write(i, text, isWrapped = false, hidden = false) {
      buffer.cursorY = i;
      rows[i] = {
        isWrapped,
        translateToString: (_, start, end) => text.slice(start, end),
        getCell: () => ({ getCode: () => 45, getWidth: () => 1, isInvisible: () => Number(hidden) }),
      };
    },
    enter(extra = {}) { emit("key", { key: "\r", domEvent: { key: "Enter", ...extra } }); },
    next() { buffer.cursorY++; emit("feed"); emit("parsed"); },
  };
}

test("detached Enter still checks the owner's prompt, shell echo and sensitive paste marker", () => {
  const f = fixture();
  f.write(0, "Password: ");
  f.capture.beginEnter();
  f.next();
  f.write(1, "$ ");
  f.capture.markSensitive();
  f.capture.beginEnter();
  f.write(1, "$ echo detached");
  f.next();
  assert.deepEqual(f.records, [["echo detached", true]]);
  f.capture.dispose();
});

test("event review is independent of history and waits for a displayed command, never a login response", () => {
  const reviewed = [];
  const f = fixture("ssh", () => (command, sensitive) => reviewed.push([command, sensitive]));
  f.enable(false);
  f.write(0, "Password: ");
  f.enter();
  f.next();
  f.write(1, "$ ");
  f.enter();
  f.enable(true);
  f.write(1, "$ echo late");
  f.next();
  f.write(2, "$ echo draft");
  f.capture.markSensitive();
  f.enter();
  f.capture.cancelHistory();
  f.next();
  f.write(3, "$ echo hidden", false, true);
  f.enter();
  f.next();
  assert.deepEqual(reviewed, [["echo late", false], ["echo draft", true]]);
  assert.deepEqual(f.records, []);
  f.capture.dispose();
});

test("only an echoed line after Enter at a matching prompt can create a history entry", () => {
  for (const [shell, prompt] of [
    ["cmd", "C:\\작업 folder>"], ["powershell", "PS D:\\Project> "],
    ["ssh", "user@server:~$ "], ["ssh", "[root@my-host ~]# "], ["ssh", "$ "],
  ]) {
    const f = fixture(shell);
    f.write(0, prompt + "echo server output");
    f.next();
    f.write(1, prompt + "echo par");
    f.enter();
    f.emit("parsed");
    assert.deepEqual(f.records, []);
    f.write(1, prompt + "echo partial");
    f.next();
    assert.deepEqual(f.records, [["echo partial", false]]);
    assert.equal(f.marker().isDisposed, true);
    f.capture.dispose();
  }
});

test("a hidden reply, login question, cursor-only prompt or concealed text is never collected", () => {
  for (const row of ["Password: ", "암호: ", "OTP> ", "Enter passphrase for key", "login: ", "user@host:~$ ", "$ "]) {
    const f = fixture();
    f.write(0, row);
    f.enter();
    f.next();
    assert.deepEqual(f.records, []);
  }
  const f = fixture();
  f.write(0, "$ echo visible");
  f.enter();
  f.write(0, "$ echo concealed", false, true);
  f.next();
  assert.deepEqual(f.records, []);
});

test("alternate screen, mouse tracking, disabled recording and IME composition do not arm capture", () => {
  const f = fixture();
  f.write(0, "$ echo test");
  f.buffer.type = "alternate";
  f.enter();
  f.buffer.type = "normal";
  f.terminal.modes.mouseTrackingMode = "vt200";
  f.enter();
  f.terminal.modes.mouseTrackingMode = "none";
  f.enable(false);
  f.enter();
  f.enable(true);
  f.enter({ isComposing: true });
  f.next();
  assert.equal(f.marker(), undefined);
  assert.deepEqual(f.records, []);
});

test("changed prompts, stale markers, screen changes, resize, disposal and disabled history cancel pending rows", () => {
  for (const cancel of [
    f => f.write(0, "admin@else:~$ echo different"),
    f => f.marker().dispose(),
    f => f.emit("buffer"),
    f => f.emit("resize"),
    f => f.capture.dispose(),
    f => f.enable(false),
    f => f.capture.cancel(),
  ]) {
    const f = fixture();
    f.write(0, "$ echo test");
    f.enter();
    cancel(f);
    f.next();
    assert.deepEqual(f.records, []);
    assert.ok(f.marker().isDisposed);
  }
});

test("wraps are reassembled once and a sensitive paste stays marked across editing", () => {
  const f = fixture();
  f.write(0, "$ echo hello ");
  f.write(1, "world", true);
  f.capture.markSensitive();
  f.enter();
  f.emit("parsed");
  f.write(2, "!", true);
  f.emit("parsed");
  assert.deepEqual(f.records, []);
  f.next();
  f.write(3, "$ pwd");
  f.enter();
  f.next();
  assert.deepEqual(f.records, [["echo hello world!", true], ["pwd", false]]);
  assert.equal(RegExp.input, "");
});

test("rapid Enter or marker cancellation cannot expose a sensitive snippet on delayed echo", () => {
  for (const interrupt of [() => {}, f => f.emit("resize"), f => f.capture.cancel()]) {
    const f = fixture();
    f.write(0, "user@host:~$ ");
    f.capture.markSensitive();
    f.enter();
    interrupt(f);
    f.enter();
    f.write(0, "user@host:~$ echo example");
    f.next();
    f.write(1, "user@host:~$ pwd");
    f.enter();
    f.next();
    assert.deepEqual(f.records, [["echo example", true], ["pwd", false]]);
  }
});

test("a sensitive paste arriving during a prior echo still masks the following submission", () => {
  const f = fixture();
  f.write(0, "$ echo first");
  f.enter();
  f.capture.markSensitive();
  f.next();
  f.write(1, "$ echo second");
  f.enter();
  f.next();
  assert.equal(f.records[1][1], true);
});

test("a rejected atomic paste does not mask the next command or clear another paste's protection", () => {
  for (const other of ["none", "before", "after"]) {
    const f = fixture();
    if (other === "before") f.capture.markSensitive();
    const rejected = f.capture.markSensitive();
    if (other === "after") f.capture.markSensitive();
    rejected();
    f.write(0, "$ echo sample");
    f.enter();
    f.next();
    assert.deepEqual(f.records, [["echo sample", other !== "none"]]);
  }
});

test("replay requires the cursor after an empty prompt, with no trailing command or password prompt", () => {
  const f = fixture();
  const prefix = "user@host:~$ ";
  f.buffer.cursorX = prefix.length;
  f.write(0, prefix);
  assert.equal(historyPromptReady(f.terminal, "ssh"), true);
  f.write(0, prefix + "echo existing");
  assert.equal(historyPromptReady(f.terminal, "ssh"), false);
  f.buffer.cursorX += 3;
  assert.equal(historyPromptReady(f.terminal, "ssh"), false);
  f.write(0, "Password: ");
  f.buffer.cursorX = 10;
  assert.equal(historyPromptReady(f.terminal, "ssh"), false);
  f.write(0, prefix);
  f.buffer.cursorX = prefix.length;
  f.terminal.modes.mouseTrackingMode = "vt200";
  assert.equal(historyPromptReady(f.terminal, "ssh"), false);
  f.terminal.modes.mouseTrackingMode = "none";
  f.buffer.type = "alternate";
  assert.equal(historyPromptReady(f.terminal, "ssh"), false);
});
