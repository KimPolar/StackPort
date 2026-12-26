import { strict as assert } from "node:assert";
import { test } from "node:test";
import { backupTemplateChanges } from "../src/backupTemplateChanges.ts";

const plan = (name, extra) => ({
  profile_id: "internal-" + name, profile_name: name, revision: 1,
  project_name: "주간", engine: "SQLite", environment: "DEV", ...extra,
});
const template = (items, options) => ({
  id: "internal-template", revision: 1, current_revision: 2, reviewed: true, recorded_at: 111,
  definition: { name: "기본", items, ...options },
});
const a = plan("첫째");
const b = plan("둘째");
const c = plan("셋째");
const d = plan("넷째");

test("ignores storage metadata, omitted defaults and the order of conditions and variables", () => {
  const fifth = plan("다섯째", {
    depends_on: [a.profile_id, b.profile_id], on_failure_of: [c.profile_id, d.profile_id],
    prefix: { source: "previous_run", profile_id: a.profile_id },
  });
  const before = template([a, b, c, d, fifth], { variables: { X: "1", Y: "2" } });
  const after = template([{ ...a, depends_on: [], on_failure_of: [] }, b, c, d, {
    ...fifth, depends_on: [b.profile_id, a.profile_id], on_failure_of: [d.profile_id, c.profile_id],
  }], { variables: { Y: "2", X: "1" }, max_parallelism: 1, retry_failed_steps: false });
  assert.deepEqual(backupTemplateChanges(before, { ...after, revision: 2, current_revision: 3, recorded_at: 222 }), []);
  assert.deepEqual(backupTemplateChanges(template([a, b]), template([a, b], { variables: {} })), []);
});

test("matches plans by identity, with no reorder noise from added or removed plans", () => {
  const before = template([a, b, c]);
  const replacement = { ...d, profile_name: a.profile_name, project_name: "야간", environment: "PROD" };
  const after = template([b, c, replacement], { name: "교차 프로젝트" });
  assert.deepEqual(backupTemplateChanges(before, after), [
    { kind: "changed", title: "템플릿 이름", detail: "기본 → 교차 프로젝트" },
    { kind: "removed", title: "첫째", detail: "주간 · SQLite · DEV" },
    { kind: "added", title: "첫째", detail: "야간 · SQLite · PROD" },
  ]);
  const changes = backupTemplateChanges(before, template([d, c, b]));
  assert.deepEqual(changes.filter(item => item.kind === "changed"), [
    { kind: "changed", title: "계획 순서", detail: "셋째 3 → 2, 둘째 2 → 3" },
  ]);
  const moved = backupTemplateChanges(before, template([c, b, d]));
  assert.equal(moved.find(item => item.title === "계획 순서").detail, "셋째 3 → 1");
});

test("groups plan metadata and condition changes without displaying raw identifiers", () => {
  const before = template([a, b, { ...c, depends_on: [a.profile_id], on_failure_of: [b.profile_id] }]);
  const after = template([a, b, {
    ...c, profile_name: "새 이름", project_name: "다른 프로젝트", engine: "MySQL", revision: 9, environment: "PROD",
    depends_on: [b.profile_id], on_failure_of: [a.profile_id],
  }]);
  const changes = backupTemplateChanges(before, after);
  assert.equal(changes.length, 1);
  assert.equal(changes[0].title, "새 이름");
  assert.equal(changes[0].kind, "changed");
  assert.match(changes[0].detail, /이전 이름 셋째.*주간 → 다른 프로젝트.*SQLite → MySQL.*DEV → PROD.*v1 → v9/);
  assert.match(changes[0].detail, /성공 조건 해제 첫째, 추가 둘째.*실패 조건 해제 둘째, 추가 첫째/);
  assert.doesNotMatch(JSON.stringify(changes), /internal-/);
});

test("resolves old and new dependencies in the correct version and counts unknown references", () => {
  const before = template([a, b, { ...c, depends_on: [a.profile_id], on_failure_of: ["internal-missing"] }]);
  const after = template([d, b, { ...c, depends_on: [d.profile_id, b.profile_id, "internal-other"] }]);
  const changes = backupTemplateChanges(before, after);
  assert.equal(changes.find(item => item.title === "셋째").detail, "성공 조건 해제 첫째, 추가 넷째, 둘째 외 1개 · 실패 조건 해제 1개");
  assert.doesNotMatch(JSON.stringify(changes), /internal-/);
});

test("shows settings, review status and sorted variable names without including values", () => {
  const before = template([a, b], { variables: { A: "private-old", X: "private-x", C: "same" } });
  const after = template([a, b], { max_parallelism: 2, retry_failed_steps: true,
    variables: { B: "private-new", A: "other-value", Z: "private-z", C: "same" } });
  assert.deepEqual(backupTemplateChanges({ ...before, reviewed: false }, after), [
    { kind: "changed", title: "검토 상태", detail: "검토 대기 → 검토 완료" },
    { kind: "changed", title: "동시 실행 한도", detail: "1개 → 2개" },
    { kind: "changed", title: "계획의 재시도 설정", detail: "사용 안 함 → 사용" },
    { kind: "removed", title: "배치 일반 변수", detail: "X" },
    { kind: "added", title: "배치 일반 변수", detail: "B, Z" },
    { kind: "changed", title: "배치 일반 변수", detail: "A" },
  ]);
});

test("detects all prefix source and value changes without displaying their contents", () => {
  const variants = [
    undefined,
    { source: "literal", value: "private-old" }, { source: "literal", value: "private-new" },
    { source: "variable", name: "X" }, { source: "variable", name: "Y" },
    { source: "previous_run", profile_id: a.profile_id }, { source: "previous_run", profile_id: b.profile_id },
  ];
  const withPrefix = prefix => template([a, b, { ...c, depends_on: [a.profile_id, b.profile_id], prefix }]);
  for (const left of variants) for (const right of variants) {
    const changes = backupTemplateChanges(withPrefix(left), withPrefix(structuredClone(right)));
    assert.deepEqual(changes, left === right ? [] : [
      { kind: "changed", title: "셋째", detail: "파일 이름 접두어 변경" },
    ]);
  }
});
