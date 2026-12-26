import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";
import xterm from "@xterm/xterm";
import { readTerminalBufferLine } from "../src/terminalBufferLine.ts";

const hooks = registerHooks({ resolve(specifier, context, next) {
  if (context.parentURL?.endsWith("/src/terminalLinks.ts") && specifier === "./terminalBufferLine") {
    return next(specifier + ".ts", context);
  }
  return next(specifier, context);
} });
const { attachTerminalLinks, safeTerminalUrl } = await import("../src/terminalLinks.ts");
hooks.deregister();

async function fixture(t, text, cols = 100) {
  const terminal = new xterm.Terminal({ cols, rows: 10 });
  await new Promise(done => terminal.write(text, done));
  let provider;
  terminal.registerLinkProvider = value => {
    provider = value;
    return { dispose() { provider = undefined; } };
  };
  const reviewed = [];
  const previous = terminal.options.linkHandler;
  const registration = attachTerminalLinks(terminal, url => reviewed.push(url));
  t.after(() => { registration.dispose(); terminal.dispose(); });
  return {
    terminal, registration, previous, reviewed,
    line: row => readTerminalBufferLine(terminal.buffer.active, row, cols),
    links(y = 1) {
      let result;
      provider?.provideLinks(y, links => { result = links ?? []; });
      return result;
    },
  };
}

test("review uses the canonical HTTP(S) destination and preserves path and query semantics", () => {
  assert.equal(safeTerminalUrl("HTTPS://Server.Example:443"), "https://server.example/");
  assert.equal(safeTerminalUrl("http://[::1]:8080/a%20b?x=1&y=2#ok"), "http://[::1]:8080/a%20b?x=1&y=2#ok");
  assert.equal(safeTerminalUrl("https://example.org/문서"), "https://example.org/%EB%AC%B8%EC%84%9C");
  assert.equal(safeTerminalUrl("https://example.org/?secret=value"), "https://example.org/?secret=value");
  assert.equal(RegExp.input, "");
});

test("rejects hidden credentials, malformed addresses, control characters and non-web schemes", () => {
  for (const text of [
    "ftp://example.org", "file:///C:/", "mailto:user@example.org", "javascript:alert(1)", "//example.org",
    " https://example.org", "https:example.org", "https:\n//example.org", "https:////example.org",
    "http://user:pass@example.org", "http://@example.org", "http://%65xample.org", "http://x\\@example.org",
    "http://:0", "http://host:65536", "http://a b", "http://a\u0007b", "https://a\u202eb",
    "https://a/\u200b", "https://a/%0a", "https://a/%E2%80%AE", "https://a/%xx", "https://a/\ud800",
    "https://example.com/" + "x".repeat(4096), "https://example.com/" + "가".repeat(500),
  ]) assert.equal(safeTerminalUrl(text), null, text);
  assert.equal(RegExp.input, "");
});

test("a soft wrap preserves Korean cells, a combining mark and the gap before a wide glyph", async t => {
  const f = await fixture(t, "a\u0301bcde한글한번\r\nnext", 10);
  const line = f.line(1);
  assert.equal(line.text, "a\u0301bcde한글한번");
  assert.equal(line.startRow, 0);
  assert.equal(line.endRow, 1);
  assert.deepEqual(line.ranges(1, 2), [{ row: 0, x: 0, width: 1 }]);
  assert.deepEqual(line.ranges(6, 9), [{ row: 0, x: 5, width: 4 }, { row: 1, x: 0, width: 2 }]);
  assert.deepEqual(line.ranges(0, 0), []);
  assert.equal(f.line(2).text, "next");
});

test("xterm receives the same one-based link range on both wrapped rows", async t => {
  const f = await fixture(t, "한글 e\u0301 https://a.test/문서.\r\nother", 16);
  for (const y of [1, 2]) {
    const links = f.links(y);
    assert.equal(links.length, 1);
    assert.equal(links[0].text, "https://a.test/문서");
    assert.deepEqual(links[0].range, { start: { x: 8, y: 1 }, end: { x: 10, y: 2 } });
  }
  assert.deepEqual(f.links(3), []);
});

test("prose punctuation stays outside links while path parentheses and IPv6 brackets remain", async t => {
  const f = await fixture(t, "(https://example.org/a(b)). [http://[::1]] ‘https://host/한글’");
  assert.deepEqual(f.links().map(link => link.text), ["https://example.org/a(b)", "http://[::1]", "https://host/한글"]);
  assert.deepEqual(f.reviewed, []);
});

test("plain URLs and OSC 8 targets go through the same review callback on left click only", async t => {
  const f = await fixture(t, "https://example.org");
  const [link] = f.links();
  const osc = f.terminal.options.linkHandler;
  assert.equal(osc.allowNonHttpProtocols, false);
  osc.activate({ button: 0 }, "https://user:secret@example.org");
  osc.activate({ button: 0 }, "file:///C:/work");
  link.activate({ button: 2 }, link.text);
  f.terminal.hasSelection = () => true;
  link.activate({ button: 0 }, link.text);
  assert.deepEqual(f.reviewed, []);
  f.terminal.hasSelection = () => false;
  link.activate({ button: 0 }, link.text);
  osc.activate({ button: 0 }, "https://actual.example.org/path");
  assert.deepEqual(f.reviewed, ["https://example.org/", "https://actual.example.org/path"]);
  f.registration.dispose();
  assert.equal(f.links(), undefined);
  assert.equal(f.terminal.options.linkHandler, f.previous);
  link.activate({ button: 0 }, link.text);
  assert.equal(f.reviewed.length, 2);
});

test("truncated, concealed, oversized, or invalid text yields no clickable partial target", async t => {
  const f = await fixture(t, "https://hidden.\x1b[8mexample.org\x1b[0m\r\nhttps://a@b xhttps://x javascript:https://a");
  assert.equal(f.line(0), null);
  assert.deepEqual(f.links(), []);
  assert.deepEqual(f.links(2), []);
  const long = await fixture(t, "https://a/" + "z".repeat(350), 10);
  assert.equal(long.line(1), null);
  assert.equal(long.line(35), null);
  assert.deepEqual(long.links(), []);
});
