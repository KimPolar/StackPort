import assert from "node:assert/strict";
import { test } from "node:test";
import { filterTerminalLines } from "../src/terminalFilter.ts";

const filter = (text, pattern, caseSensitive = false) => filterTerminalLines({ text, pattern, caseSensitive });

test("matches lines once, preserving the first Unicode hit and its UTF-16 offsets", () => {
  const text = "정상\r\n📁 경고 A 경고 a\n경고 a\r\n";
  assert.deepEqual(filter(text, "경고 a"), {
    total: 3, matched: 2, lines: [
      { number: 2, text: "📁 경고 A 경고 a", start: 3, end: 7, before: false, after: false },
      { number: 3, text: "경고 a", start: 0, end: 4, before: false, after: false },
    ],
  });
  assert.deepEqual(filter(text, "^경고 A", true), { total: 3, matched: 0, lines: [] });
  assert.equal(filter(text, "^경고 A").matched, 1);
  assert.equal(filter(text, "\\p{Emoji_Presentation}").lines[0].end, 2);
  assert.equal(filter(text, "상\\s+📁").matched, 0);
});

test("counts blank lines and zero-width matches without inventing a trailing line", () => {
  assert.deepEqual(filter("", "^"), { total: 0, matched: 0, lines: [] });
  const result = filter("\r\nx\n\n\r\n", "^$");
  assert.equal(result.total, 4);
  assert.equal(result.matched, 3);
  assert.deepEqual(result.lines.map(line => line.number), [1, 3, 4]);
  assert.ok(result.lines.every(line => line.text === "" && line.start === 0 && line.end === 0));
  assert.equal(filter("  \n\r", "  ").matched, 1);
  assert.equal(filter("a\rb\r", "\\r$").lines[0].text, "a\rb\r");
  const zero = filter("🍇한글", "(?=한)").lines[0];
  assert.deepEqual([zero.start, zero.end], [2, 2]);
});

test("clips context on both sides without splitting emoji or losing the hit", () => {
  const left = "가".repeat(254);
  const right = "나".repeat(254);
  const text = "x".repeat(300) + "🪐" + left + "경고" + right + "🌍" + "y".repeat(300);
  const [line] = filter(text, "경고").lines;
  assert.deepEqual(line, {
    number: 1, text: left + "경고" + right, start: 254, end: 256, before: true, after: true,
  });
  assert.equal(line.text.slice(line.start, line.end), "경고");
});

test("clips oversized hits and keeps an empty match at the end inside the preview", () => {
  const text = "a" + "🪐".repeat(400);
  const [wide] = filter(text, ".+").lines;
  assert.deepEqual(wide, {
    number: 1, text: "a" + "🪐".repeat(255), start: 0, end: 511, before: false, after: true,
  });
  const [last] = filter(text, "$").lines;
  assert.deepEqual(last, {
    number: 1, text: "🪐".repeat(256), start: 512, end: 512, before: true, after: false,
  });
});

test("counts the entire snapshot while returning just the first 200 matching lines", () => {
  const result = filter("skip\nmatch\n".repeat(357), "^match$");
  assert.equal(result.total, 714);
  assert.equal(result.matched, 357);
  assert.equal(result.lines.length, 200);
  assert.equal(result.lines[0].number, 2);
  assert.equal(result.lines.at(-1).number, 400);
});

test("bounds both pattern and snapshot in JavaScript code units", () => {
  const pattern = "📁".repeat(256);
  assert.equal(filter(pattern, pattern).matched, 1);
  assert.throws(() => filter("x", pattern + "x"), /512자/);
  const snapshot = "📁".repeat(4 * 1024 * 1024);
  assert.equal(filter(snapshot, "^📁").matched, 1);
  assert.throws(() => filter(snapshot + "x", "x"), /8,388,608자/);
});

test("rejects empty, malformed and invalid input without exposing output or patterns", () => {
  const text = "PRIVATE_OUTPUT";
  for (const pattern of ["", "PRIVATE_PATTERN[", "PRIVATE_PATTERN".repeat(40), null, ["PRIVATE_PATTERN"]]) {
    assert.throws(() => filter(text, pattern), error => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /[가-힣]/);
      assert.doesNotMatch(error.message, /PRIVATE/);
      return true;
    });
  }
  assert.throws(() => filterTerminalLines(null), /입력/);
  assert.throws(() => filter(text, "x", "true"), /입력/);
});
