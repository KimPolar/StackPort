import assert from "node:assert/strict";
import { createRequire, registerHooks } from "node:module";
import { test } from "node:test";

const { Terminal } = createRequire(import.meta.url)("@xterm/xterm");
const hooks = registerHooks({ resolve(specifier, context, next) {
  if (context.parentURL?.match(/\/src\/terminal(TimeLog|LogMask)\.ts$/) && specifier.startsWith("./terminal")) {
    return next(specifier + ".ts", context);
  }
  return next(specifier, context);
} });
const { createTerminalTimeLog, emptyTimeLogSnapshot } = await import("../src/terminalTimeLog.ts");
hooks.deregister();

function fixture(t, cols = 80, conpty = false) {
  const terminal = new Terminal({
    rows: 4, cols, scrollback: 40, allowProposedApi: true,
    windowsPty: conpty ? { backend: "conpty" } : undefined,
  });
  const log = createTerminalTimeLog(terminal, conpty);
  t.after(() => { log.dispose(); terminal.dispose(); });
  return {
    log, terminal, write: data => new Promise(done => terminal.write(data, done)),
    lines: () => log.text().split("\r\n").slice(0, -1).map(line => {
      assert.match(line, /^\[\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z\] /);
      return line.slice(27);
    }),
  };
}

test("capture starts on request, timestamps completed rows only, preserves data on pause and erases on clear", async t => {
  const { log, write, lines, terminal } = fixture(t);
  await write("old\r\nin progress");
  assert.equal(log.getSnapshot(), emptyTimeLogSnapshot);
  const changes = [];
  const unsubscribe = log.subscribe(() => changes.push(log.getSnapshot()));
  log.start();
  const initial = log.getSnapshot();
  assert.equal(initial.status, "recording");
  assert.ok(Object.isFrozen(initial));
  log.start();
  assert.equal(log.getSnapshot(), initial);
  await write(" from earlier\r\n\r\nfirst\r\n한글\r\nunfinished");
  assert.deepEqual(lines(), ["first", "한글"]);
  assert.equal(log.getSnapshot().bytes, Buffer.byteLength(log.text()));
  assert.equal(changes.length, 2, "one write should notify subscribers once");
  log.stop();
  assert.equal(terminal.markers.length, 0);
  assert.equal(log.getSnapshot().status, "stopped");
  const snapshot = log.getSnapshot();
  await write("\r\nwhile paused\r\n");
  assert.equal(log.getSnapshot(), snapshot);
  log.start();
  await write("resumed\r\n");
  assert.deepEqual(lines(), ["first", "한글", "resumed"]);
  unsubscribe();
  const total = changes.length;
  log.clear();
  assert.equal(changes.length, total);
  assert.equal(log.getSnapshot(), emptyTimeLogSnapshot);
  assert.equal(log.text(), "");
  assert.equal(terminal.markers.length, 0);
  log.dispose();
  log.start();
  await write("no more\r\n");
  assert.equal(log.text(), "");
});

test("wrapped wide cells, carriage returns, split ANSI writes, scrollback and redraw", async t => {
  const { log, write, lines, terminal } = fixture(t, 10);
  log.start();
  await write("\x1b[32m123456789한");
  await write("글\x1b[0m\r\n10%\r95%\r100%\r\n");
  await write("\x1b[1A\r100%\r\n");
  assert.deepEqual(lines(), ["123456789한글", "100%"]);
  terminal.resize(13, 4);
  await write("repeat\r\n".repeat(100));
  assert.equal(log.getSnapshot().count, 102);
  assert.equal(lines().at(-1), "repeat", "identical messages on distinct rows remain distinct");
  assert.equal(terminal.markers.length, 1);
});

test("ConPTY redraw does not copy pre-start buffer, and drops only right-edge padding", async t => {
  const { log, write, lines } = fixture(t, 12, true);
  await write("before\r\n");
  log.start();
  await write("current\r\n");
  await write("\x1b[2J\x1b[Hbefore\r\ncurrent\r\nfinal       \r\ntrailing  \r\n");
  assert.deepEqual(lines(), ["current", "final", "trailing  "]);
});

test("starting with the cursor above older output cannot introduce those rows into a new log", async t => {
  const { log, write, lines } = fixture(t);
  await write("prior\r\nstill prior\r\n\x1b[2A");
  log.start();
  await write("\r\n\r\nnew\r\n");
  assert.deepEqual(lines(), ["new"]);
});

test("ConPTY forward cursor positioning commits the output before CMD redraws the prompt", async t => {
  const { log, terminal, write, lines } = fixture(t, 80, true);
  await write("C:\\>");
  log.start();
  log.noteInput("echo SP-FIRST\r");
  await write("echo SP-FIRST\r\n\x1b[?25lSP-FIRST\x1b[4;1HC:\\>\x1b[?25h");
  assert.equal(terminal.buffer.normal.cursorY, 3);
  assert.deepEqual(lines(), ["SP-FIRST"]);
  await write("\x1b[2;1HSP-FIRST\x1b[4;1H");
  assert.deepEqual(lines(), ["SP-FIRST"]);
  log.stop();
  await write("\x1b[2;1Hpaused\x1b[4;1H");
  assert.deepEqual(lines(), ["SP-FIRST"]);
  const ssh = fixture(t);
  ssh.log.start();
  await ssh.write("cursor-only\x1b[4;1H");
  assert.deepEqual(ssh.lines(), []);
});

test("echoes, edits, bracketed multi-line pastes, concealed cells and alternate screens are excluded", async t => {
  const { log, write, lines } = fixture(t, 18);
  log.start();
  log.noteInput("private");
  await write("private");
  log.noteInput(" words\r");
  await write(" words\r\nok\r\n");
  log.noteInput("\x1b[200~one\r\ntwo\r\x1b[201~");
  await write("one\r\ntwo\r\naccepted\r\n\x1b[8mconcealed\x1b[0m\r\n");
  await write("\x1b[?1049h");
  log.noteInput("alternate entry");
  await write("screen\r\n\x1b[?1049l");
  log.noteInput("\x1b[I");
  await write("last\r\n");
  assert.deepEqual(lines(), ["ok", "accepted", "last"]);
  assert.equal(log.getSnapshot().masked, 4);
});

test("automatic xterm reports do not start editing or cancel pending echo suppression", async t => {
  const { log, write, lines, terminal } = fixture(t);
  const replies = [];
  const data = terminal.onData(value => { replies.push(value); log.noteInput(value); });
  t.after(() => data.dispose());
  log.start();
  await write("first\r\n\x1b[6n\x1b[5n\x1b[?6n\x1b[c\x1b[>c\x1b[?25$p\x1bP$qm\x1b\\");
  assert.ok(replies.includes("\x1b[2;1R") && replies.includes("\x1b[0n") && replies.includes("\x1b[?1;2c"));
  await write("second\r\nthird\r\n");
  log.noteInput("typed");
  await write("\x1b[6n");
  log.noteInput("\r");
  await write("typed\r\nfourth\r\n");
  assert.deepEqual(lines(), ["first", "second", "third", "fourth"]);
  assert.equal(log.getSnapshot().masked, 1);
});

test("a suppressed echo can introduce a secret block; pauses do not reset its classifier", async t => {
  const { log, write, lines } = fixture(t, 16);
  const other = fixture(t, 16);
  log.start();
  other.log.start();
  log.noteInput("typed\r");
  await write("-----BEGIN PRIVATE KEY-----\r\n");
  log.stop();
  log.start();
  await write("sensitive body\r\n-----END PRIVATE KEY-----\r\nPassword: hidden\r\nsafe\r\n");
  await other.write("unrelated\r\n");
  assert.deepEqual(other.lines(), ["unrelated"]);
  assert.deepEqual(lines(), ["safe"]);
  assert.equal(log.getSnapshot().masked, 4);
});

test("concealed, wrapped private block headers keep subsequent visible details out of the log", async t => {
  const { log, write, lines } = fixture(t, 16);
  log.start();
  await write("\x1b[8m-----BEGIN PRIVATE KEY-----\x1b[0m\r\nbody\r\n-----END PRIVATE KEY-----\r\nsafe\r\n");
  assert.deepEqual(lines(), ["safe"]);
  assert.equal(log.getSnapshot().masked, 3);
});

test("session events are opt-in, independent from output and confined to one interval and tab", async t => {
  const { log, write, lines } = fixture(t);
  const other = fixture(t);
  other.log.start();
  assert.equal(other.log.beginCommand(), undefined);
  other.log.control("clear");
  assert.equal(log.beginCommand(), undefined);
  const preferences = { commands: true, controls: true };
  log.start(preferences);
  preferences.controls = false;
  log.beginCommand()("echo visible", false);
  log.beginCommand()("secret=omit", false);
  log.beginCommand()("echo hidden", true);
  log.beginCommand()("echo a@example.org", false);
  log.beginCommand()(" echo prefixed", false);
  log.beginCommand()("select * from x where id = 12", false);
  log.noteInput("\x0c");
  log.control("clear");
  await write("after clear\r\n");
  const late = log.beginCommand();
  log.stop();
  log.control("interrupt");
  assert.equal(log.beginCommand(), undefined);
  log.start({ commands: false, controls: false });
  late("echo old", false);
  log.control("interrupt");
  await write("\x1b[?1049h");
  assert.equal(log.beginCommand(), undefined);
  log.control("clear");
  await write("\x1b[?1049l");
  log.stop();
  const raw = log.inputText();
  assert.equal(log.getSnapshot().eventBytes, Buffer.byteLength(raw));
  assert.equal(log.getSnapshot().eventCount, 3);
  assert.deepEqual(raw.split("\r\n").slice(0, -1).map(line => {
    const event = JSON.parse(line);
    assert.equal(event.at, new Date(event.at).toISOString());
    assert.deepEqual(Object.keys(event), ["at", "type"]);
    return event.type;
  }), ["command", "clear", "interrupt"]);
  assert.match(log.inputText(false), /명령 제출\r\n.*Ctrl\+L\r\n.*Ctrl\+C\r\n$/);
  assert.deepEqual(lines(), ["after clear"]);
  assert.equal(other.log.inputText(), "");
  log.clear();
  assert.equal(log.getSnapshot(), emptyTimeLogSnapshot);
  assert.equal(log.inputText(), "");
  log.start();
  assert.equal(log.beginCommand(), undefined);
});

test("event choices can be enabled separately and the event cap also stops output", async t => {
  const { log, write } = fixture(t);
  log.start({ commands: true, controls: false });
  log.control("clear");
  log.beginCommand()("echo visible", false);
  assert.equal(log.getSnapshot().eventCount, 1);
  assert.equal(log.getSnapshot().count, 0);
  log.clear();
  log.start({ commands: false, controls: true });
  assert.equal(log.beginCommand(), undefined);
  for (let i = 0; i < 20_001; i++) log.control("interrupt");
  assert.equal(log.getSnapshot().eventCount, 20_000);
  assert.equal(log.getSnapshot().status, "full");
  await write("not recorded\r\n");
  assert.equal(log.text(), "");
  log.dispose();
  assert.equal(log.inputText(), "");
});

test("stop at the UTF-8 byte cap before appending a partial line", async t => {
  const { log, write } = fixture(t, 300);
  log.start();
  const row = "한".repeat(1365);
  const size = 27 + Buffer.byteLength(row) + 2;
  const capacity = Math.floor(8 * 1024 * 1024 / size);
  await write((row + "\r\n").repeat(capacity + 1));
  assert.equal(log.getSnapshot().status, "full");
  assert.equal(log.getSnapshot().count, capacity);
  assert.equal(log.getSnapshot().bytes, capacity * size);
  assert.equal(Buffer.byteLength(log.text()), capacity * size);
});

test("the line cap stops capture without discarding older events or restarting silently", async t => {
  const { log, write, terminal } = fixture(t, 10);
  log.start();
  await write("line\r\n".repeat(20_000) + "overflow\r\n");
  const full = log.getSnapshot();
  assert.equal(full.status, "full");
  assert.equal(full.count, 20_000);
  assert.equal(full.bytes, Buffer.byteLength(log.text()));
  assert.equal(terminal.markers.length, 0);
  log.start();
  await write("tail\r\n");
  assert.equal(log.getSnapshot(), full);
  log.clear();
  log.start();
  await write("new\r\n");
  assert.equal(log.getSnapshot().count, 1);
});
