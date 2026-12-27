import assert from "node:assert/strict";
import { test } from "node:test";
import { replaceSftpEntry, sftpPropertyType, unixPermissions } from "../src/sftpProperties.ts";

const stale = { name: "문서", location: "child", type_unknown: true, kind: "other", size: "7", mode: 0o755 };
const verified = { name: "문서", location: "child", kind: "file", mode: 0o640, size: null };
const other = { name: "다른 문서", location: "another", kind: "directory" };
const directory = { location: "parent", path: "/project", parent: "root", truncated: true, entries: [other, stale] };

test("an SFTP properties response replaces only its original entry and cannot inherit missing metadata", () => {
  const next = replaceSftpEntry(directory, "parent", "child", verified);
  assert.deepEqual(next, { ...directory, entries: [other, verified] });
  assert.equal(next.entries[0], other);
  assert.equal(next.entries[1].type_unknown, undefined);
  assert.equal(directory.entries[1], stale);
  assert.equal(next.entries[1].size, null);
});

test("stale SFTP properties are ignored after a directory or item change", () => {
  assert.equal(replaceSftpEntry(null, "parent", "child", verified), null);
  for (const [parent, location, result] of [
    ["second", "child", verified],
    ["parent", "another", verified],
    ["parent", "child", { ...verified, name: "바뀐 이름" }],
    ["parent", "gone", { ...verified, location: "gone" }],
    ["parent", "", { ...verified, location: "" }],
  ]) assert.equal(replaceSftpEntry(directory, parent, location, result), directory);
});

test("Unix access bits distinguish setuid, setgid and sticky bits with and without execute", () => {
  for (const [mode, symbolic] of [
    [0, "---------"], [0o640, "rw-r-----"], [0o755, "rwxr-xr-x"], [0o7777, "rwsrwsrwt"],
    [0o7644, "rwSr-Sr-T"], [0o4755, "rwsr-xr-x"], [0o2640, "rw-r-S---"], [0o1777, "rwxrwxrwt"],
  ]) assert.equal(unixPermissions(mode), symbolic);
});

test("missing SFTP types and known special files have distinct labels", () => {
  assert.equal(sftpPropertyType(stale), "유형 미확인");
  assert.equal(sftpPropertyType({ kind: "other" }), "특수 파일");
  assert.equal(sftpPropertyType({ kind: "symlink" }), "심볼릭 링크");
  assert.equal(sftpPropertyType(verified), "일반 파일");
  assert.equal(sftpPropertyType(other), "폴더");
});
