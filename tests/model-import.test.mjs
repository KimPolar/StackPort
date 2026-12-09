import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";

const hooks = registerHooks({ resolve(specifier, context, next) {
  return next(["./schemaModel", "./sqlCompletion", "./editorSyntax"].includes(specifier) &&
    /\/src\/(modelComparison|modelImport|sqlSchemaDiagram|sqlCompletion)\.ts$/.test(context.parentURL ?? "") ? specifier + ".ts" : specifier, context);
} });
const { indexSchemaDiagram } = await import("../src/sqlSchemaDiagram.ts");
const { prepareModelImport, toImportedModel } = await import("../src/modelImport.ts");
const { modelEntityLabel } = await import("../src/schemaModel.ts");
const { compareSchemaModels } = await import("../src/modelComparison.ts");
hooks.deregister();

const column = (name, primary_key_position = 0, not_null = false, default_sql = null) => ({
  name, declared_type: "TEXT", primary_key_position, not_null, default_sql,
});
const foreignKey = (id, sequence, target_table, from_column, to_column = null) => ({
  id, sequence, target_table, from_column, to_column, on_update: "RESTRICT", on_delete: "CASCADE",
});

test("compares independently imported models by SQLite names and preserves stored-version renames", () => {
  const tables = [{ name: "Entry", columns: [column("name", 1)], foreign_keys: [] }];
  const load = () => toImportedModel(prepareModelImport(tables, indexSchemaDiagram(tables).relationships, new Set(["Entry"])), "Fixture", "sqlite");
  const baseline = load();
  const independent = load();
  assert.equal(compareSchemaModels(baseline, independent, { sameModel: false }).unchanged, 1);
  const [entry] = independent.entities;
  entry.columns.push({ id: "new-column", name: "notes", data_type: "TEXT", required: false, primary_key: false });
  assert.deepEqual(compareSchemaModels(baseline, independent, { sameModel: false }).differences[0].members[0].change,
    { operation: "add_column", entity: entry.id, column: "new-column" });
  assert.equal(compareSchemaModels(baseline, independent, { sameModel: false, live: { blockedAdds: new Set([baseline.entities[0].id]) } }).differences[0].members[0].change, undefined);
  const renamed = structuredClone(baseline);
  renamed.entities[0].name = "EntryArchive";
  const [change] = compareSchemaModels(baseline, renamed, { sameModel: true }).differences;
  assert.deepEqual(change.members, [{ category: "엔터티", name: "이름", before: "Entry", after: "EntryArchive" }]);
});

test("scopes the PostgreSQL comparison and disables DDL for restricted columns and tables", () => {
  const tables = [
    { name: "7", source: { schema: "report", name: "Item" }, columns: [column("id", 1), column("generated")], foreign_keys: [] },
    { name: "11", source: { schema: "archive", name: "Item" }, columns: [column("id", 1)], foreign_keys: [] },
  ];
  const preview = prepareModelImport(tables, indexSchemaDiagram(tables, name => name).relationships, new Set(tables.map(table => table.name)));
  const baseline = toImportedModel(preview, "Fixture", "postgres");
  const current = structuredClone(baseline);
  const [report, archive] = current.entities;
  report.columns[1].default_sql = "'value'";
  report.columns.push({ id: "notes", name: "notes", data_type: "text", required: false, primary_key: false });
  archive.columns[0].required = true;
  const live = { schema: "report", blockedAdds: new Set([report.id]), blockedDefaults: new Map([[report.id, new Set(["generated"])]]) };
  const result = compareSchemaModels(baseline, current, { sameModel: false, live });
  assert.deepEqual(result.differences.map(item => item.name), ['report."Item"']);
  assert.deepEqual(result.differences[0].members.map(member => [member.name, member.change]), [["generated", undefined], ["notes", undefined]]);
});

test("imports an implicit composite SQLite reference in declared key order", () => {
  const parent = { name: "Parent", columns: [column("version", 2, true), column("code", 1, true, "'New'")], foreign_keys: [] };
  const child = { name: "Child", columns: [column("code"), column("p_version", 0, true)], foreign_keys: [
    foreignKey(1, 1, "parent", "p_version"), foreignKey(1, 0, "parent", "CODE"),
    foreignKey(2, 0, "Missing", "code", "id"),
  ] };
  const tables = [parent, child];
  const index = indexSchemaDiagram(tables).relationships;
  const reduced = prepareModelImport(tables, index, new Set(["Child"]));
  assert.deepEqual([reduced.links.length, reduced.excluded, reduced.unresolved], [0, 1, 1]);
  const preview = prepareModelImport(tables, index, new Set(["Parent", "Child"]));
  const model = toImportedModel(preview, "Imported", "sqlite");
  const [p, c] = model.entities;
  assert.equal(model.format, 2);
  assert.equal(model.engine, "sqlite");
  assert.equal(model.kind, "physical");
  assert.deepEqual(p.columns.map(item => item.primary_key_position), [2, 1]);
  assert.equal(p.columns[1].default_sql, "'New'");
  const relation = model.relationships[0];
  assert.deepEqual(relation.fields, [
    { source: c.columns[0].id, target: p.columns[1].id },
    { source: c.columns[1].id, target: p.columns[0].id },
  ]);
  assert.equal(relation.cardinality, "many_to_one");
  assert.equal(relation.optional, true);
  assert.equal(relation.on_delete, "CASCADE");
  assert.equal(relation.on_update, "RESTRICT");
});

test("keeps PostgreSQL schema and quoted identifier case separate", () => {
  const tables = [
    { name: "7", source: { schema: "report", name: "Item" }, columns: [column("Key", 1, true), column("key", 0, true)],
      foreign_keys: [foreignKey(0, 0, "7", "key", "Key")] },
    { name: "13", source: { schema: "archive", name: "Item" }, columns: [column("Key", 1, true, "a".repeat(4097))],
      foreign_keys: [foreignKey(1, 0, "7", "Key", "Key")] },
  ];
  const preview = prepareModelImport(tables, indexSchemaDiagram(tables, name => name).relationships, new Set(["7", "13"]));
  assert.equal(preview.longDefaults, 1);
  const model = toImportedModel(preview, "Imported", "postgres");
  const [report, archive] = model.entities;
  assert.deepEqual(model.entities.map(({ schema, name }) => [schema, name]), [["report", "Item"], ["archive", "Item"]]);
  assert.equal(archive.columns[0].default_sql, undefined);
  assert.deepEqual(model.relationships[0].fields, [{ source: report.columns[1].id, target: report.columns[0].id }]);
  assert.equal(model.relationships[1].identifying, true);
  assert.equal(model.relationships[1].cardinality, "one_to_one");
  assert.equal(modelEntityLabel({ name: 'table"Name', schema: "space.dot" }), '"space.dot"."table""Name"');
});
