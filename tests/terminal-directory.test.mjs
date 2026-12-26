import assert from "node:assert/strict";
import { test } from "node:test";
import { recoveredTerminalId, sshDirectoryCommand } from "../src/terminalDirectory.ts";

test("manual SFTP disconnect and folded panel choices follow only the matching SSH tab", () => {
  const recoveries = [{ from: "second", to: "last" }, { from: "first", to: "second" },
    { from: "other", to: "unrelated" }];
  assert.equal(recoveredTerminalId("first", recoveries), "last");
  assert.equal(recoveredTerminalId("second", recoveries), "last");
  assert.equal(recoveredTerminalId("unrelated", recoveries), "unrelated");
  assert.equal(recoveredTerminalId("other", recoveries), "unrelated");
  assert.equal(recoveredTerminalId("first", undefined), "first");
});

test("prepares the exact absolute SFTP path without submitting it", () => {
  for (const path of ["/", "//srv//folder/", "/ 자료/📁/e\u0301 /%2F ", "/a\\b/../c"]) {
    assert.equal(sshDirectoryCommand(path), "cd '" + path + "'");
  }
  for (const path of ["", ".", "../a", "~", " -", "-P", " /srv", "C:\\dir", "file:///srv"]) {
    assert.equal(sshDirectoryCommand(path), null);
  }
});

test("quotes apostrophes and keeps shell expansions and history references literal", () => {
  assert.equal(sshDirectoryCommand("/a'b'"), "cd '/a'\\''b'\\'''");
  const path = "/'!$; $(pwd) \x60pwd\x60 \"$HOME\" & | * ? [a] #";
  assert.equal(sshDirectoryCommand(path), "cd '/'\\''!$; $(pwd) \x60pwd\x60 \"$HOME\" & | * ? [a] #'");
});

test("rejects terminal controls, line and direction changes, and corrupt Unicode", () => {
  for (const [first, last] of [[0, 31], [127, 159], [0x2028, 0x202e], [0x2066, 0x2069]]) {
    for (let code = first; code <= last; code++) {
      assert.equal(sshDirectoryCommand("/x" + String.fromCharCode(code) + "y"), null);
    }
  }
  for (const char of ["\u061c", "\u200e", "\u200f", "\ud800", "\udfff", "\ufffd"]) {
    assert.equal(sshDirectoryCommand("/x" + char + "y"), null);
  }
});

test("counts UTF-8 bytes after quoting, including cd and both outer quotes", () => {
  for (const path of ["/" + "a".repeat(4089), "/" + "한".repeat(1363), "/" + "a".repeat(4085) + "'"]) {
    assert.equal(Buffer.byteLength(sshDirectoryCommand(path)), 4095);
    assert.equal(sshDirectoryCommand(path + "a"), null);
  }
  assert.equal(sshDirectoryCommand("/" + "'".repeat(1023)), null);
  assert.equal(sshDirectoryCommand("/" + "a".repeat(4096)), null);
});
