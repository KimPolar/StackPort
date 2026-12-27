import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { workspaceSearchTerms } from "../src/workspaceSearch.ts";

const hooks = registerHooks({ resolve(name, context, next) {
  return next(["./databaseCatalog", "./sqlTemplateMetadata", "./workspaceSearch"].includes(name) ? name + ".ts" : name, context);
} });
const { checkProjectPlan, matchesProjectItem, projectItems } = await import("../src/projectItems.ts");
hooks.deregister();

const base = { id: "shared", name: "주문 2", revision: 4 };
const model = { ...base, has_draft: true, draft_stamp: "private-stamp" };
const dashboard = { ...base, chart_count: 3, source: { kind: "sqlite_object", object: "private-table" } };
const query = { ...base, folder: "월별 정산", dialect: "postgres", sql: "SELECT 'private-note'" };
const plan = { project_id: "owner", profile_id: base.id, profile_name: base.name, revision: 5,
  engine: "MySQL · MariaDB", environment: "DEV", directory: "D:/private-path" };

test("same-name project items match normalized Korean, numbers, kinds and public details only", () => {
  const items = projectItems("owner", [model], [dashboard], [query], [plan]);
  const search = input => items.filter(item => matchesProjectItem(workspaceSearchTerms(input), item)).map(item => item.kind);
  assert.deepEqual(search("주문 ２").sort(), ["backup", "dashboard", "model", "query"]);
  assert.deepEqual(search("데이터 모델 초안 erd"), ["model"]);
  assert.deepEqual(search("대시보드 차트 3개"), ["dashboard"]);
  assert.deepEqual(search("sql 템플릿 정산 POSTGRESQL"), ["query"]);
  assert.deepEqual(search("백업 계획 mariadb dev"), ["backup"]);
  assert.deepEqual(search("정산 초안"), []);
  assert.deepEqual(search("private"), []);
  assert.doesNotMatch(JSON.stringify(items), /private|SELECT/i);
});

test("natural Korean sorting is stable for duplicate names regardless of catalog order", () => {
  const models = [{ ...model, id: "b" }, { ...model, id: "a" }, { ...model, id: "c", name: "주문 10" }];
  const ordered = projectItems("owner", models, [], [], []);
  assert.deepEqual(ordered.map(item => item.id), ["a", "b", "c"]);
  assert.deepEqual(projectItems("owner", models.reverse(), [], [], []), ordered);
});

test("only supported plans in the active project are indexed and only one unchanged plan may open", () => {
  const other = { ...plan, project_id: "other" };
  const unsupported = { ...plan, engine: "unknown" };
  const items = projectItems("owner", [], [], [], [other, unsupported, plan]);
  assert.equal(items.length, 1);
  const [item] = items;
  assert.equal(item.engine, "mysql");
  checkProjectPlan("owner", item, [other, plan]);
  for (const plans of [[], [other], [plan, plan], [{ ...plan, profile_id: "different" }],
    [{ ...plan, revision: 6 }], [{ ...plan, profile_name: "주문 3" }],
    [{ ...plan, engine: "SQLite" }], [{ ...plan, environment: "PROD" }]]) {
    assert.throws(() => checkProjectPlan("owner", item, plans), /백업 계획/);
  }
});
