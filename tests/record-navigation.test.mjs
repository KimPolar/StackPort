import assert from "node:assert/strict";
import { test } from "node:test";
import { BookmarkLimit, readBookmarks, recordBookmarkKey, recordPosition, recordScopeKey, recordStamp, writeBookmark } from "../src/recordNavigation.ts";

const scope = {
  engine: "sqlite", profile: "alpha", revision: "D:/secret/고객.sqlite", schema: "main", table: "orders",
  projection: ["번호", "위치"],
  clauses: { conjunction: "all", filters: [{ column: "주소", condition: { kind: "eq", value: { kind: "text", value: "somewhere" } } }],
    sort: [{ column: "번호", direction: "asc", nulls: "default" }] },
};
const row = [
  { name: "번호", type: "bigint", value: "9007199254740993" },
  { name: "위치", type: "text", value: "서울" },
];

test("a full bookmark store can replace only the explicitly confirmed oldest entry across scopes", async () => {
  const key = await recordScopeKey(scope);
  const large = Array.from({ length: 500 }, (_, i) => ({
    scope: "b".repeat(64), stamp: "c".repeat(64), row: i + 1, saved: i + 1,
  }));
  let raw = JSON.stringify(large);
  const api = { getItem: () => raw, setItem: (_, data) => { raw = data; } };
  const save = replace => writeBookmark(api, key, 1, "d".repeat(64), replace);
  assert.throws(() => save(), BookmarkLimit);
  assert.equal(raw, JSON.stringify(large));
  const stale = large[0];
  large[0] = { ...stale, saved: 600 };
  raw = JSON.stringify(large);
  assert.throws(() => save(stale), error => error instanceof BookmarkLimit && error.oldest.row === 2);
  assert.equal(raw, JSON.stringify(large));
  assert.equal(save(large[1]).length, 1);
  const remaining = readBookmarks(api);
  assert.equal(remaining.length, 500);
  assert.ok(remaining.some(mark => mark.saved === 600));
  assert.ok(!remaining.some(mark => mark.saved === 2));
});

test("record jumps are one-based, exact to the last u32 page and reject partial numerals", () => {
  for (const size of [50, 100]) {
    assert.deepEqual(recordPosition("01", size), { row: 1, index: 0, page: 0 });
    assert.equal(recordPosition(String(size), size).index, size - 1);
    assert.deepEqual(recordPosition(String(size + 1), size), { row: size + 1, index: 0, page: 1 });
    const last = 2 ** 32 * size;
    assert.equal(recordPosition(String(last), size).page, 0xffffffff);
    for (const input of ["", "0", "-1", "1e1", "2.4", "+3", "5행", "last", "9007199254740993", String(last + 1)]) {
      assert.throws(() => recordPosition(input, size), /입력|범위/);
    }
  }
});

test("bookmark scopes isolate connections, projection sets, filter literals and sort direction", async () => {
  const key = await recordScopeKey(scope);
  assert.equal(key, await recordScopeKey({ ...scope, projection: scope.projection.toReversed() }));
  for (const patch of [
    { profile: "beta" }, { schema: "different" }, { revision: 5 }, { engine: "oracle" }, { table: "x" },
    { projection: ["번호"] }, { clauses: { ...scope.clauses, conjunction: "any" } },
    { clauses: { ...scope.clauses, filters: [] } },
    { clauses: { ...scope.clauses, sort: [{ ...scope.clauses.sort[0], direction: "desc" }] } },
  ]) assert.notEqual(await recordScopeKey({ ...scope, ...patch }), key);
});

test("bookmark comparisons retain null, empty, lossy text and adjacent bigint values, independent of field order", async () => {
  assert.equal(await recordStamp(row), await recordStamp(row.toReversed()));
  const digests = new Set();
  for (const patch of [{}, { truncated: true }, { value: null }, { value: "" }, { value: "9007199254740992" }, { lossy: true }])
    digests.add(await recordStamp([{ ...row[0], ...patch }, row[1]]));
  assert.equal(digests.size, 6);
});

test("bookmark updates retain other scopes and never persist raw query or cell content", async () => {
  const storage = new Map();
  const api = { getItem: key => storage.get(key) ?? null, setItem: (key, data) => storage.set(key, data) };
  const a = await recordScopeKey(scope);
  const b = await recordScopeKey({ ...scope, profile: "other" });
  const stamp = await recordStamp(row);
  writeBookmark(api, a, 7, stamp);
  writeBookmark(api, b, 7, stamp);
  assert.deepEqual(writeBookmark(api, a, 13, stamp).map(mark => mark.row), [13, 7]);
  assert.deepEqual(writeBookmark(api, a, 7, null).map(mark => mark.row), [13]);
  assert.equal(readBookmarks(api).filter(mark => mark.scope === b).length, 1);
  assert.doesNotMatch(storage.get(recordBookmarkKey), /서울|고객|9007199254740993|orders|somewhere|alpha/);
  for (const malformed of ["!", "{}", '[{"row":2}]', JSON.stringify([readBookmarks(api)[0], readBookmarks(api)[0]])]) {
    storage.set(recordBookmarkKey, malformed);
    assert.throws(() => writeBookmark(api, a, 14, stamp));
    assert.equal(storage.get(recordBookmarkKey), malformed);
  }
});
