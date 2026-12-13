import { strict as assert } from "node:assert";
import { registerHooks } from "node:module";
import { test } from "node:test";

const hooks = registerHooks({ resolve(specifier, context, next) {
  return next(["./sqlSchemaDiagram", "./sqlCompletion", "./editorSyntax"].includes(specifier) &&
    /\/src\/(diagramAnalysis|sqlSchemaDiagram|sqlCompletion)\.ts$/.test(context.parentURL ?? "") ? specifier + ".ts" : specifier, context);
} });
const { catalogDiagramTables, indexSchemaDiagram, layoutSchemaDiagram } = await import("../src/sqlSchemaDiagram.ts");
const { analyzeDiagram } = await import("../src/diagramAnalysis.ts");
hooks.deregister();

const column = (name, primary_key_position = 0) => ({ name, primary_key_position, declared_type: "TEXT" });
const key = (id, sequence, target_table, from_column, to_column = null) => ({
  id, sequence, target_table, from_column, to_column, on_update: "NO ACTION", on_delete: "CASCADE",
});

test("reports unknown explicit SQL Server reference columns and disabled keys", () => {
  const parent = { name: "30", label: "[archive].[parent]", columns: [column("id", 1)], foreign_keys: [] };
  const child = { name: "48", label: "[dbo].[child]", columns: [column("reference")], foreign_keys: [
    { ...key(1, 0, "30", "reference"), target_column_unknown: true, validated: false },
    { ...key(2, 0, "missing:2", "reference"), disabled: true, validated: false },
  ] };
  const { relationships } = indexSchemaDiagram([parent, child]);
  const links = relationships.get("48");
  assert.equal(links[0].issue, "missing_columns");
  assert.equal(links[0].fields[0].target, null);
  const issues = analyzeDiagram([parent, child], links, { catalog: "sql_server" });
  assert.ok(issues.some(issue => issue.title === "SQL Server 미검증 외래 키"));
  assert.ok(issues.some(issue => issue.title === "SQL Server 비활성 외래 키" && issue.detail.includes("조회할 수 없는 참조 테이블")));
});

test("does not infer Oracle target columns or mislabel Oracle constraint enforcement", () => {
  const parent = { id: 30, name: "30", source: { schema: "Archive", name: "Parent" }, columns: [column("ID", 1)], foreign_keys: [] };
  const child = { id: 48, name: "48", source: { schema: "App", name: "Child" }, columns: [column("parent_id")],
    foreign_keys: [key(1, 0, "30", "parent_id"), key(2, 0, "missing:2", "parent_id")],
    reference_states: { 1: { disabled: false, validated: false }, 2: { disabled: true, validated: false } } };
  const tables = catalogDiagramTables([parent, child]);
  const links = indexSchemaDiagram(tables).relationships.get("48");
  assert.deepEqual(links.map(link => link.issue), ["missing_columns", "missing_table"]);
  assert.equal(links[0].fields[0].target, null);
  const issues = analyzeDiagram(tables, links, { catalog: "oracle" });
  assert.ok(issues.some(issue => issue.title === "Oracle 미검증 외래 키"));
  assert.ok(issues.some(issue => issue.title === "Oracle 비활성 외래 키"));
});

test("orders implicit composite keys by PK position and identifies unresolved definitions", () => {
  const parent = { name: "Parent", columns: [column("rev", 2), column("code", 1)], foreign_keys: [] };
  const child = { name: "child", columns: [column("ref_code"), column("ref_rev")], foreign_keys: [
    key(0, 1, "PARENT", "ref_rev"), key(0, 0, "PARENT", "REF_CODE"),
    key(1, 0, "Parent", "ref_code"),
    key(2, 0, "Parent", "ref_rev", "missing"),
    key(3, 0, "unknown", "ref_rev", "id"),
  ] };
  const index = indexSchemaDiagram([parent, child]);
  const [composite, wrongSize, invalidColumn, missingTable] = index.relationships.get("child");
  assert.equal(composite.target, "Parent");
  assert.equal(composite.issue, null);
  assert.deepEqual(composite.fields, [{ source: "ref_code", target: "code" }, { source: "ref_rev", target: "rev" }]);
  assert.equal(wrongSize.issue, "missing_columns");
  assert.equal(invalidColumn.issue, "missing_columns");
  assert.equal(missingTable.issue, "missing_table");
  assert.equal(index.relationships.get("Parent").length, 3);
});

test("places outgoing, incoming, reciprocal and self relationships", () => {
  const a = { name: "a", columns: [column("id", 1)], foreign_keys: [
    key(0, 0, "b", "id"), key(1, 0, "a", "id"), key(2, 0, "missing", "id"),
  ] };
  const b = { name: "b", columns: [column("id", 1)], foreign_keys: [key(0, 0, "a", "id")] };
  const c = { name: "c", columns: [column("id", 1)], foreign_keys: [key(0, 0, "a", "id")] };
  const index = indexSchemaDiagram([a, b, c]);
  const layout = layoutSchemaDiagram("a", index.relationships.get("a"));
  const [incoming, reciprocal, dangling] = layout.neighbors;
  assert.ok(incoming.x < layout.center.x);
  assert.equal(incoming.name, "c");
  assert.ok(reciprocal.x > layout.center.x);
  assert.equal(reciprocal.name, "b");
  assert.equal(reciprocal.reverse, true);
  assert.equal(dangling.missing, true);
  assert.ok(layout.loop);
  assert.equal(layoutSchemaDiagram("isolated", []).neighbors.length, 0);
});

test("finds isolated tables, name candidates and actionable reference issues", () => {
  const t1 = { name: "t1", label: "report.order_item", source: { schema: "report", name: "order_item" },
    columns: [{ ...column("order_id"), not_null: true }, column("OrderId")], foreign_keys: [
      { ...key(0, 0, "t3", "order_id", "id"), name: "pending_fk", validated: false, on_delete: "SET NULL" },
      key(1, 0, "missing", "order_id", "id"),
    ] };
  const t2 = { name: "t2", label: "report.OrderItem", source: { schema: "report", name: "OrderItem" }, columns: [column("id")], foreign_keys: [] };
  const t3 = { name: "t3", label: "archive.order_item", source: { schema: "archive", name: "order_item" }, columns: [column("id", 1)], foreign_keys: [] };
  const tables = [t1, t2, t3];
  const index = indexSchemaDiagram(tables, name => name);
  const links = index.relationships.get("t1");
  const findings = analyzeDiagram(tables, links);
  assert.deepEqual(findings.filter(item => item.category === "isolated").map(item => item.tables[0].id), ["t2"]);
  assert.deepEqual(findings.filter(item => item.category === "naming").map(item => item.tables.map(table => table.id)), [["t1", "t2"], ["t1", "t3"], ["t1"]]);
  assert.ok(findings.some(item => item.title === "PostgreSQL 미검증 외래 키"));
  assert.ok(findings.some(item => item.title === "참조 대상 테이블을 확인할 수 없음"));
  assert.ok(findings.some(item => item.title === "필수 열과 삭제 SET NULL 충돌"));
  assert.equal(analyzeDiagram(tables, links, { catalog: "postgres" }).some(item => item.title.includes("SET NULL 충돌")), false);
});
