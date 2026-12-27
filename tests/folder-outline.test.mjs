import assert from "node:assert/strict";
import { test } from "node:test";
import { collapseBranch, expandBranch, folderRows, startOutline, syncOutline } from "../src/folderOutline.ts";

function folder(name, location, extra) {
  return { kind: "directory", name, location, hidden: false, name_is_lossy: false, ...extra };
}

const directory = (location, entries, path = location) => ({ location, entries, path, truncated: false });
const home = directory("A", [folder("하위 10", "B"), folder("하위 2", "C")], "/home");
const branch = directory("B", [folder("하위의 하위", "D")]);
const leaf = directory("D", []);
const locations = tree => folderRows(tree, false).map(row => row.location);

test("a tree holds only addressable directories and retains the server's opaque location keys", () => {
  const tree = startOutline(directory("opaque", [
    folder("자료", "QUJD_w"), folder("중복", "QUJD_w"), folder("끊김", null), folder("자기", "opaque"),
    folder("표시 불가", "bad", { name_is_lossy: true }), folder("링크", "link", { kind: "symlink" }),
    folder(".비공개", "hidden", { hidden: true }), folder("파일", "file", { kind: "file" }),
    folder("미확인", "unknown", { kind: "other", type_unknown: true }),
  ], "/"));
  assert.deepEqual(locations(tree), ["opaque", "QUJD_w"]);
  assert.equal(folderRows(tree, true).length, 3);
  assert.deepEqual(tree.branches.get("opaque").folders.find(item => item.location === "QUJD_w"),
    { name: "자료", location: "QUJD_w", hidden: false });
});

test("collapsing a folder invalidates only that branch, including its cached descendants", () => {
  const original = startOutline(home);
  const full = expandBranch(expandBranch(original, "B", branch), "D", leaf);
  assert.deepEqual(locations(original), ["A", "C", "B"]);
  assert.deepEqual(locations(full), ["A", "C", "B", "D"]);
  const last = folderRows(full, false).at(-1);
  assert.equal(last.level, 3);
  assert.equal(last.parent, "B");
  assert.ok(last.expanded && last.empty);
  const closed = collapseBranch(full, "B");
  assert.deepEqual([...closed.branches.keys()], ["A"]);
  assert.equal(folderRows(expandBranch(closed, "B", branch), false).at(-1).expanded, false);
  assert.equal(full.branches.size, 3);
});

test("opening known folders preserves siblings, reroots at a new parent and resets on unrelated paths", () => {
  const tree = syncOutline(syncOutline(startOutline(home), branch), leaf);
  assert.deepEqual(locations(tree), ["A", "C", "B", "D"]);
  const parent = syncOutline(tree, directory("X", [folder("home", "A")]));
  assert.deepEqual(locations(parent), ["X", "A", "C", "B", "D"]);
  assert.deepEqual(locations(syncOutline(parent, directory("new", []))), ["new"]);
  assert.deepEqual(locations(syncOutline(tree, directory("A", [folder("하위 2", "C")]))), ["A", "C"]);
});

test("aliases, cycles and incomplete lists cannot produce misleading folder branches", () => {
  const tree = startOutline(home);
  assert.throws(() => expandBranch(tree, "B", directory("elsewhere", [])), /경로가 바뀌었습니다/);
  assert.equal(expandBranch(tree, "removed", directory("removed", [])), tree);
  const cycle = expandBranch(tree, "B", directory("B", [folder("상위", "A")]));
  assert.deepEqual(locations(cycle), ["A", "C", "B"]);
  const partial = folderRows(startOutline({ ...leaf, truncated: true }), false)[0];
  assert.ok(partial.truncated && !partial.empty);
});

test("deep and broad listings are bounded and still allow navigation by opening the folder", () => {
  const chain = i => directory(String(i), [folder("child", String(i + 1))]);
  let deep = startOutline(chain(1));
  for (let i = 2; i <= 31; i++) deep = expandBranch(deep, String(i), chain(i));
  assert.throws(() => expandBranch(deep, "32", chain(32)), /폴더 이름을 선택/);
  assert.deepEqual(locations(syncOutline(deep, chain(32))), ["32", "33"]);
  const children = prefix => Array.from({ length: 2000 }, (_, index) => folder("folder" + index, prefix + index));
  const wide = startOutline(directory("root", children("A")));
  const first = expandBranch(wide, "A0", directory("A0", children("B")));
  assert.throws(() => expandBranch(first, "A1", directory("A1", children("C"))), /접거나/);
  assert.equal(locations(first).length, 4001);
});
