import assert from "node:assert/strict";
import { test } from "node:test";
import { compareFolderTrees, relationLabels, relationNames } from "../src/folderComparison.ts";

const sides = { left: "왼쪽", right: "오른쪽" };
const file = (name, modified = 1) => ({ name, kind: "file", size: "4", modified });
const tree = (entries, ...folders) => ({ folders: [{ relative_path: "", entries, issue: null }, ...folders] });

test("single-side results keep their keys and use the selected pane labels", () => {
  const { rows } = compareFolderTrees(tree([file("a")]), tree([file("b")]), sides);
  const labels = relationNames(sides);
  assert.deepEqual(rows.map(row => row.relation), ["local", "remote"]);
  assert.deepEqual(rows.map(row => labels[row.relation]), ["왼쪽에만 있음", "오른쪽에만 있음"]);
  assert.deepEqual(rows.map(row => relationLabels[row.relation]), ["로컬에만 있음", "원격에만 있음"]);
  assert.deepEqual(labels, { ...relationLabels, local: "왼쪽에만 있음", remote: "오른쪽에만 있음" });
});

test("timestamp differences name the newer side without changing local and remote defaults", () => {
  const left = tree([file("a", 2), file("b")]);
  const right = tree([file("a"), file("b", 2)]);
  const details = labels => compareFolderTrees(left, right, labels).rows.map(row => row.detail);
  assert.deepEqual(details(), ["로컬 수정 시각이 더 최근", "원격 수정 시각이 더 최근"]);
  assert.deepEqual(details(sides), ["왼쪽 수정 시각이 더 최근", "오른쪽 수정 시각이 더 최근"]);
});

test("incomplete subfolders mark missing entries as unverified on the correct side", () => {
  const directory = { name: "data", kind: "directory" };
  const left = tree([directory], { relative_path: "data", entries: [file("a")], issue: "목록 제한" });
  const right = tree([directory], { relative_path: "data", entries: [file("b")], issue: "접근 제한" });
  const { rows, localIncomplete, remoteIncomplete } = compareFolderTrees(left, right, sides);
  assert.equal(localIncomplete, 1);
  assert.equal(remoteIncomplete, 1);
  assert.deepEqual(rows.map(({ name, relation, detail }) => [name, relation, detail]), [
    ["data", "unknown", "왼쪽 · 목록 제한 · 오른쪽 · 접근 제한"],
    ["data/a", "unknown", "오른쪽 목록 미확인 · 접근 제한"],
    ["data/b", "unknown", "왼쪽 목록 미확인 · 목록 제한"],
  ]);
});

test("missing server type metadata cannot prove a type mismatch", () => {
  const known = tree([file("a")]);
  const unknown = tree([{ name: "a", kind: "other", type_unknown: true }]);
  for (const [left, right] of [[known, unknown], [unknown, known]]) {
    const [row] = compareFolderTrees(left, right, sides).rows;
    assert.equal(row.relation, "unknown");
    assert.equal(row.detail, "유형 미확인");
  }
  const other = tree([{ name: "a", kind: "other" }]);
  assert.equal(compareFolderTrees(known, other).rows[0].relation, "difference");
});
