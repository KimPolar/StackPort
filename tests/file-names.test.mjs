import { test } from "node:test";
import assert from "node:assert/strict";
import { isLocalFilename, suggestedMergedFilename } from "../src/fileBrowse.ts";

test("SFTP file names produce safe single-component Windows download and merge suggestions", () => {
  for (const name of ["", ".", "..", "a/b", "..\\x", "report:1.txt", "CON.txt", "lpt²", "aux .csv",
      "COM4.dat", "nul", "CONOUT$", "x?", "a\0b", "report.", "report ", "x".repeat(256)]) {
    assert.equal(isLocalFilename(name), false, name);
    assert.equal(suggestedMergedFilename(name), "병합 결과.txt");
  }
  assert.equal(isLocalFilename("COM10.txt"), true);
  assert.equal(suggestedMergedFilename("보고서.ver2.txt"), "보고서.ver2.merged.txt");
  assert.equal(suggestedMergedFilename(".env"), ".env.merged");
  assert.equal(suggestedMergedFilename("x".repeat(249)), "병합 결과.txt");
});
