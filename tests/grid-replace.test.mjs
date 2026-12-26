import { test } from "node:test";
import assert from "node:assert/strict";
import { replaceColumn } from "../src/gridReplace.ts";

test("replace works on exact, non-overlapping literals and skips missing or untouched values", () => {
  const before = [null, "aaa", "Aa", "", "aa aa", "AA"];
  const result = replaceColumn(before, "aa", "$&$1");
  assert.equal(result.matches, 3);
  assert.deepEqual([...result.changes], [[1, "$&$1a"], [4, "$&$1 $&$1"]]);
  assert.equal(before[1], "aaa");
  assert.equal(before[4], "aa aa");
});

test("clearing text creates an empty string and preserves original line endings", () => {
  const result = replaceColumn(["강남", "강남\r\n역", "강남\n강남", null], "강남", "");
  assert.deepEqual([...result.changes], [[0, ""], [1, "\r\n역"], [2, "\n"]]);
  assert.equal(result.matches, 4);
});

test("empty or unchanged patterns do not create drafts", () => {
  for (const [find, next] of [["", "!"], [".*", ".*"], ["^핀", "new"]]) {
    assert.deepEqual(replaceColumn(["핀.*"], find, next), { matches: 0, changes: new Map() });
  }
});

test("the native character limit is checked for the whole column before staging any row", () => {
  const limit = "📌".repeat(4096);
  assert.equal(replaceColumn(["+"], "+", limit).changes.get(0), limit);
  const tooLong = replaceColumn(["+", "e+"], "+", limit);
  assert.match(tooLong.error, /4,096/);
  assert.equal(tooLong.changes.size, 0);
  assert.equal(tooLong.matches, 0);
  const expanding = replaceColumn(["+".repeat(4096)], "+", "a".repeat(4096));
  assert.equal(expanding.changes.size, 0);
  assert.match(expanding.error, /4,096/);
});
