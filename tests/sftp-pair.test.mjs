import assert from "node:assert/strict";
import { test } from "node:test";
import { canCopyBetween, copyDestination, initialPair, pairScope, resolvePair } from "../src/sftpPair.ts";

const item = { name: "보고서", kind: "file", location: "file", size: "42", modified: 1700000000 };
const directory = { location: "folder", path: "/home", entries: [item] };
const sessions = ["a", "b", "c"].map(id => ({ id, directory }));
const copy = { from: { id: "a", location: "folder" }, to: { id: "b", location: "folder" }, item };

test("pairing keeps the visible session on the right and pins both session IDs", () => {
  assert.equal(initialPair([sessions[0]]), null);
  const ids = initialPair(sessions, "a");
  assert.deepEqual(ids, { left: "b", right: "a" });
  assert.equal(resolvePair(sessions.slice(1), ids), null);
  assert.equal(resolvePair(sessions, { left: "a", right: "a" }), null);
  assert.equal(resolvePair(sessions.toReversed(), ids).left.id, "b");
});

test("an internal drag is confined to the ordered server and folder IDs", () => {
  const [left, right, third] = sessions;
  const scope = pairScope({ left, right });
  assert.ok(scope);
  assert.equal(pairScope(null), null);
  assert.equal(pairScope({ left, right: { ...right, directory: null } }), null);
  assert.notEqual(scope, pairScope({ left: right, right: left }));
  assert.notEqual(scope, pairScope({ left, right: third }));
  assert.notEqual(scope, pairScope({ left: { ...left, directory: { ...directory, location: "new" } }, right }));
});

test("a paired queue pins every source and the exact child of the displayed destination", () => {
  const second = { ...item, location: "file2", name: "next.txt" };
  const folder = { location: "opaque-child", name: "문서", kind: "directory" };
  const left = { id: "a", directory: { ...directory, entries: [second, item] } };
  const right = { id: "b", directory: { ...directory, entries: [folder] } };
  const queue = { kind: "copy", from: copy.from, to: { ...copy.to, path: "/" }, folder, files: [item, second] };
  assert.ok(canCopyBetween({ left, right }, queue));
  assert.deepEqual(copyDestination(queue), { path: "/문서", location: folder.location });
  assert.equal(canCopyBetween({ left, right }, { ...queue, folder: { ...folder, location: "old" } }), false);
  for (const files of [[], [item, item], [item, { ...second, size: "1" }], [item, { ...second, kind: "directory" }]]) {
    assert.equal(canCopyBetween({ left, right }, { ...queue, files }), false);
  }
  for (const change of [{ kind: "symlink" }, { name_is_lossy: true }, { name: "old" }]) {
    const changed = { ...right, directory: { ...directory, entries: [{ ...folder, ...change }] } };
    assert.equal(canCopyBetween({ left, right: changed }, queue), false);
  }
});

test("copy requires both original folders and the exact listed file in either direction", () => {
  const [left, right, third] = sessions;
  assert.ok(canCopyBetween({ left, right }, copy));
  assert.ok(canCopyBetween({ left: right, right: left }, copy));
  assert.equal(canCopyBetween(null, copy), false);
  assert.equal(canCopyBetween({ left, right: third }, copy), false);
  assert.equal(canCopyBetween({ left, right: { ...right, directory: null } }, copy), false);
  assert.equal(canCopyBetween({ left, right }, { ...copy, to: copy.from }), false);
  assert.equal(canCopyBetween({ left, right }, { ...copy, from: { ...copy.from, location: "moved" } }), false);
  for (const change of [{ kind: "symlink" }, { name_is_lossy: true }, { size: "43" }, { modified: null }]) {
    const changed = { ...left, directory: { ...directory, entries: [{ ...item, ...change }] } };
    assert.equal(canCopyBetween({ left: changed, right }, copy), false);
  }
});
