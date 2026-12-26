import assert from "node:assert/strict";
import { test } from "node:test";
import { editAction, editActive, editGuidance, editRange, filterEdits } from "../src/editHistory.ts";

const names = new Map([["a", "서울 지점"], ["b", "부산 지점"]]);
const entries = ["running", "committing", "committed", "rolled_back", "unknown", "rejected", "aborted"]
  .map((status, i) => ({
    status, profile_id: i % 2 ? "b" : "a", table: "Orders", operation: "postgres.edit.row",
    engine: "postgres", environment: "PROD", planned_rows: 2, issue: "constraint",
    statements: [{ sql: "UPDATE ... SET excluded_from_filter=$1" }],
  }));

test("edit history only searches display fields and narrows the finished records to clear", () => {
  const filter = (q, engine = "", status = "") => filterEdits(entries, names, q, engine, status);
  assert.deepEqual(filter(" orders  부산  prod ", "postgres", "attention").map(x => x.status), ["rolled_back", "rejected"]);
  assert.deepEqual(filter("변경", "postgres", "committed").map(x => x.status), ["committed"]);
  assert.deepEqual(filter("", "mysql"), []);
  assert.deepEqual(filter("excluded_from_filter"), []);
  assert.deepEqual(filter("", "", "attention"), entries.slice(3));
  assert.deepEqual(entries.filter(editActive), entries.slice(0, 2));
  assert.equal(editRange(3, 1), "3번째 행");
  assert.equal(editRange(501, 500), "501–1,000번째 행");
  assert.equal(editAction("sqlite.row.paste"), "붙여넣기");
  assert.equal(editAction("mysql.grid.update"), "행 변경");
});

test("distinguishes uncertain commits from confirmed rollbacks and never suggests a blind retry", () => {
  const outcome = status => editGuidance(entries.find(e => e.status === status));
  assert.match(outcome("committed").help, /롤백할 수 없습니다/);
  assert.match(outcome("unknown").help, /저장됐을 수 있습니다/);
  assert.match(outcome("aborted").help, /롤백 응답을 확인하지 못했습니다/);
  assert.match(outcome("rolled_back").help, /전체 범위/);
  assert.match(outcome("rolled_back").title, /제약조건/);
  assert.match(outcome("rejected").help, /시작하지 못했습니다/);
  assert.match(outcome("committing").help, /다시 실행하지 마세요/);
  assert.match(editGuidance({ status: "rolled_back", issue: "deadlock", planned_rows: 1 }).title, /교착/);
  assert.match(editGuidance({ status: "rolled_back", issue: "conflict", planned_rows: 1 }).title, /원본 변경/);
});
