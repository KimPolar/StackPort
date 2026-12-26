import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";

const hooks = registerHooks({ resolve(specifier, context, next) {
  return next(["./schemaModel", "./modelComparison", "./sqlCompletion", "./editorSyntax", "./modelDiagramLayout"].includes(specifier) &&
    /\/src\/(modelComparison|modelImport|modelMerge|sqlSchemaDiagram|sqlCompletion)\.ts$/.test(context.parentURL ?? "") ? specifier + ".ts" : specifier, context);
} });
const { indexSchemaDiagram } = await import("../src/sqlSchemaDiagram.ts");
const { prepareModelImport, toImportedModel } = await import("../src/modelImport.ts");
const { modelEntityLabel } = await import("../src/schemaModel.ts");
const { compareSchemaModels } = await import("../src/modelComparison.ts");
const { mergeSchemaModel } = await import("../src/modelMerge.ts");
hooks.deregister();

const column = (name, primary_key_position = 0, not_null = false, default_sql = null) => ({
  name, declared_type: "TEXT", primary_key_position, not_null, default_sql,
});
const foreignKey = (id, sequence, target_table, from_column, to_column = null) => ({
  id, sequence, target_table, from_column, to_column, on_update: "RESTRICT", on_delete: "CASCADE",
});

test("imports Snowflake hybrid metadata and remaps included columns when merging saved models", () => {
  const base = {
    name: "Orders", source: { schema: "Sales", name: "Orders" }, snowflake_hybrid: true, foreign_keys: [],
    columns: [
      { ...column("ID", 1), declared_type: "NUMBER(38,0)", identity: "by_default",
        snowflake_identity: { start: "9007199254740993", increment: "-2", ordered: true } },
      column("STATUS"), column("LABEL"),
    ],
    indexes: [{ name: "IX_STATUS", unique: false, columns: [{ column: "STATUS", descending: false }], include: ["LABEL"] }],
  };
  const model = table => toImportedModel(prepareModelImport([table], new Map(), new Set([table.name])), "Example", "snowflake");
  const baseline = model(base);
  const current = model({ ...base, snowflake_hybrid: false, indexes: [], columns: [column("ID", 1), ...base.columns.slice(1)] });
  const differences = compareSchemaModels(baseline, current, { sameModel: false });
  const members = differences.differences[0].members;
  assert.ok(members.some(member => member.before?.includes("INCLUDE (LABEL)")));
  const merged = mergeSchemaModel(current, baseline, differences.matches, members.map(member => member.merge).filter(Boolean)).document;
  const table = merged.entities[0];
  assert.equal(table.snowflake_hybrid, true);
  assert.deepEqual(table.columns[0].snowflake_identity, base.columns[0].snowflake_identity);
  assert.equal(table.indexes[0].include[0], table.columns.find(field => field.name === "LABEL").id);
  assert.notEqual(table.indexes[0].include[0], baseline.entities[0].indexes[0].include[0]);
});

test("compares exact Snowflake names and merges a changed cross-schema key and index INCLUDE without SQL actions", () => {
  const columns = [column("ID", 1, true), column("CODE"), column("LABEL")];
  const tables = [
    { name: "event", source: { schema: "Sales", name: "Event" }, snowflake_hybrid: true, columns,
      indexes: [{ name: "IX_CODE", unique: false, columns: [{ column: "CODE", descending: false }], include: ["LABEL"] }],
      foreign_keys: [{ ...foreignKey(1, 0, "header", "ID", "ID"), name: "FK_HEADER", on_delete: "RESTRICT" }] },
    { name: "header", source: { schema: "Archive", name: "Header" }, snowflake_hybrid: true, columns, foreign_keys: [] },
    { name: "lower", source: { schema: "Archive", name: "header" }, snowflake_hybrid: true, columns, foreign_keys: [] },
  ];
  const load = () => toImportedModel(prepareModelImport(tables, indexSchemaDiagram(tables, value => value).relationships,
    new Set(tables.map(table => table.name))), "Snowflake", "snowflake");
  const baseline = load();
  const current = load();
  const event = current.entities[0];
  current.relationships[0].target = current.entities[2].id;
  current.relationships[0].fields[0].target = current.entities[2].columns[0].id;
  event.indexes[0].include = [event.columns[0].id];
  const eventId = baseline.entities[0].id;
  const result = compareSchemaModels(baseline, current, { sameModel: false, live: {
    schema: "Sales", common: load(), limitedCatalog: true, keyNamesKnown: true, blockedAdds: new Set(),
    indexes: new Map([[eventId, { create: false, drop: false, occupied: new Set() }]]),
    snowflakeCoverage: { unknownPrimaryKeys: new Set(), unknownColumns: new Map(), knownConstraints: new Set(),
      knownChecks: new Set(), unknownRelations: new Set(), unknownTableKinds: new Set(), completeDefinitions: new Set([eventId]) },
  } });
  assert.equal(result.differences.length, 1);
  const members = result.differences[0].members;
  assert.deepEqual(members.map(member => member.category), ["관계", "인덱스"]);
  assert.ok(members.every(member => member.origin?.kind === "model" && !member.change && member.merge));
  const merged = mergeSchemaModel(current, baseline, result.matches, members.map(member => member.merge)).document;
  assert.equal(merged.relationships.length, 1);
  assert.equal(merged.relationships[0].target, current.entities[1].id);
  assert.deepEqual(merged.entities[0].indexes[0].include, [event.columns[2].id]);
});

test("keeps Snowflake definitions outside catalog coverage out of draft merges", () => {
  const orders = { name: "orders", source: { schema: "PUBLIC", name: "ORDERS" }, foreign_keys: [],
    columns: [column("ID"), { ...column("COMMENT"), comment: "DB 메모" }] };
  const load = tables => toImportedModel(prepareModelImport(tables, new Map(), new Set(tables.map(table => table.name))), "Snowflake", "snowflake");
  const baseline = load([orders]);
  const current = load([{
    ...orders, columns: [column("ID", 1), { ...column("COMMENT"), comment: "모델 메모" }],
    constraints: [{ kind: "check", expression: '"ID" > 0' }],
    indexes: [{ name: "IX_HIDDEN", columns: [{ column: "ID", descending: false }], unique: false }],
  }, { ...orders, name: "hidden", source: { schema: "PUBLIC", name: "HIDDEN" } }]);
  const orderId = baseline.entities[0].id;
  const result = compareSchemaModels(baseline, current, { sameModel: false, live: {
    schema: "PUBLIC", common: load([orders]), limitedCatalog: true, keyNamesKnown: true, blockedAdds: new Set(),
    indexes: new Map([[orderId, { create: false, drop: false, occupied: new Set(), unknownMissing: true }]]),
    snowflakeCoverage: { unknownPrimaryKeys: new Set([orderId]), unknownColumns: new Map(),
      knownConstraints: new Set(), knownChecks: new Set(), unknownRelations: new Set([orderId]), unknownTableKinds: new Set(),
      completeDefinitions: new Set() },
  } });
  const orderDiff = result.differences[0];
  assert.equal(orderDiff.members.find(member => member.category === "기본 키").merge, undefined);
  assert.equal(orderDiff.members.find(member => member.category === "인덱스").merge, undefined);
  assert.deepEqual(orderDiff.members.filter(member => member.merge).map(member => member.name), ["COMMENT"]);
  assert.equal(result.differences[1].catalogUnknown, true);
  assert.equal(result.differences[1].merge, undefined);
});

test("prepares Snowflake changes only for confirmed tables, with exact scope and visible names", () => {
  const table = (name, schema = "PUBLIC") => ({ name, source: { schema, name }, foreign_keys: [],
    columns: [column("ID"), { ...column("LABEL"), comment: "old" }, column("STATUS")] });
  const load = tables => toImportedModel(prepareModelImport(tables, new Map(), new Set(tables.map(item => item.name))), "Live", "snowflake");
  const baseline = load([table("Existing")]);
  const current = load([table("Existing"), table("New"), table("NEW"), table("Outside", "public")]);
  const [target, added] = current.entities;
  delete target.schema;
  delete target.columns[1].comment;
  target.columns[2].comment = "edited";
  target.columns[2].data_type = "INT";
  const extra = { ...target.columns[0], id: "memo", name: "MEMO", comment: "new comment" };
  target.columns.push(extra, { ...extra, id: "key", name: "KEY" },
    { ...extra, id: "required", name: "REQUIRED", required: true },
    { ...extra, id: "default", name: "DEFAULT", default_sql: "0" });
  target.constraints = [{ id: "unique", kind: "unique", columns: ["key"] }];
  const id = baseline.entities[0].id;
  const coverage = { unknownPrimaryKeys: new Set(), unknownColumns: new Map(), knownConstraints: new Set([id]),
    knownChecks: new Set(), unknownRelations: new Set(), unknownTableKinds: new Set(),
    completeDefinitions: new Set([id]), occupiedNames: new Set(["Existing", "NEW"]) };
  const compare = overrides => compareSchemaModels(baseline, current, { sameModel: false, live: {
    schema: "PUBLIC", common: baseline, limitedCatalog: true, blockedAdds: new Set(), snowflakeCoverage: { ...coverage, ...overrides },
  } }).differences;
  const result = compare();
  assert.equal(result.length, 3);
  assert.deepEqual(result[0].members.map(member => member.change).filter(Boolean), [
    { operation: "change_comment", entity: target.id, column: target.columns[1].id },
    { operation: "add_column", entity: target.id, column: extra.id },
  ]);
  assert.equal(result[0].members.find(member => member.name === "LABEL").origin.kind, "model");
  assert.deepEqual(result[1].create, { operation: "create_table", entity: added.id });
  assert.equal(result[1].catalogUnknown, true);
  assert.equal(result[1].merge, undefined);
  assert.equal(result[2].create, undefined);
  assert.ok(compare({ occupiedNames: undefined }).every(item => !item.create && item.members.every(member => !member.change)));
  assert.ok(compare({ completeDefinitions: new Set() })[0].members.every(member => !member.change));
  for (const [original, alias] of [["FLOAT", "FLOAT8"], ["VARCHAR(20)", "NVARCHAR2(20)"],
    ["TEXT(16777216)", "VARCHAR"], ["BINARY(8388608)", "VARBINARY"], ["TEXT(1)", "CHAR"], ["TEXT(16)", "CHAR(16)"]]) {
    baseline.entities[0].columns[1].data_type = original;
    target.columns[1].data_type = alias;
    assert.equal(compare()[0].members.find(member => member.name === "LABEL").change?.operation, "change_comment");
  }
  target.snowflake_hybrid = true;
  assert.ok(compare()[0].members.every(member => !member.change));
});

test("limits Snowflake hybrid index SQL to new supported ordered keys, including selected new columns", () => {
  const table = { name: "EVENT", source: { schema: "REPORT", name: "EVENT" }, snowflake_hybrid: true, foreign_keys: [],
    columns: [column("ID", 1, true), column("A"), column("B"), { ...column("PAYLOAD"), declared_type: "VARIANT" }],
    indexes: [{ name: "IX_AB", columns: [{ column: "A", descending: false }, { column: "B", descending: false }], unique: false },
      { name: "IX_REMOVED", columns: [{ column: "A", descending: false }], unique: false }] };
  const baseline = toImportedModel(prepareModelImport([table], new Map(), new Set(["EVENT"])), "Live", "snowflake");
  const current = structuredClone(baseline);
  const entity = current.entities[0];
  const [id, a, b, payload] = entity.columns.map(column => column.id);
  entity.columns.push({ ...entity.columns[1], name: "C", id: "c" });
  const index = (name, keys, include = []) => ({ name, id: name, unique: false, include,
    columns: keys.map(column => ({ column, descending: false })) });
  entity.indexes = [index("IX_AB", [a, b], [id]), index("IX_DUP", [a, b]), index("IX_BA", [b, a], [id]),
    index("IX_BAD_KEY", [payload]), index("IX_BAD_INCLUDE", [b], [payload]), index("IX_C", ["c"]),
    { ...index("IX_UNIQUE", [b]), unique: true }, { ...index("IX_PARTIAL", [b]), where_sql: "B > 0" }];
  const compare = () => compareSchemaModels(baseline, current, { sameModel: false, live: {
    schema: "REPORT", blockedAdds: new Set(), indexes: new Map([[entity.id, { create: true, drop: false, occupied: new Set() }]]),
    snowflakeCoverage: { occupiedNames: new Set(["EVENT"]), unknownPrimaryKeys: new Set(), unknownColumns: new Map(),
      knownConstraints: new Set(), knownChecks: new Set(), unknownRelations: new Set(), unknownTableKinds: new Set(),
      completeDefinitions: new Set([entity.id]) },
  } }).differences[0].members.filter(member => member.category === "인덱스" && member.change).map(member => member.change);
  assert.deepEqual(compare(), ["IX_BA", "IX_C"].map(index => ({ operation: "set_index", entity: entity.id, index, replace: false })));
  entity.columns.at(-1).required = true;
  assert.deepEqual(compare().map(change => change.index), ["IX_BA"]);
  entity.snowflake_hybrid = false;
  assert.deepEqual(compare(), []);
});

test("compares MySQL references across the chosen database and preserves model actions when catalog rules are hidden", () => {
  const tables = [
    { name: "sale.order", source: { schema: "sale", name: "order" },
      columns: [column("id", 1, true), column("parent_id"), column("note", 0, false, "NULL")],
      foreign_keys: [foreignKey(1, 0, "archive.parent", "parent_id", "id")] },
    { name: "archive.parent", source: { schema: "archive", name: "parent" },
      columns: [column("id", 1, true)], foreign_keys: [] },
  ];
  const snapshot = toImportedModel(prepareModelImport(tables, indexSchemaDiagram(tables).relationships,
    new Set(tables.map(table => table.name))), "Live", "mysql");
  const model = structuredClone(snapshot);
  delete model.entities[0].columns[2].default_sql;
  model.relationships[0].on_delete = "SET NULL";
  const compare = (baseline, current = model) => compareSchemaModels(baseline, current, { sameModel: false,
    live: { schema: "sale", blockedAdds: new Set(), keyNamesKnown: true, limitedCatalog: true, common: snapshot } });
  const known = compare(snapshot);
  assert.equal(known.matches.length, 2);
  assert.deepEqual(known.differences[0].members.map(member => member.category), ["관계"]);
  assert.match(known.differences[0].members[0].name, /archive\.parent/);
  assert.ok(known.differences[0].members[0].merge);
  const limited = structuredClone(snapshot);
  delete limited.relationships[0].on_delete;
  const unknown = compare(limited).differences[0].members[0];
  assert.match(unknown.before, /삭제 확인 필요/);
  assert.equal(unknown.origin.kind, "uncertain");
  assert.equal(unknown.merge, undefined);
});

test("compares SQL Server with cross-schema references and merges only visible definitions", () => {
  const foreign = { ...foreignKey(1, 0, "2", "parent_id", "id"), on_update: "NO ACTION" };
  const tables = [
    { name: "1", source: { schema: "dbo", name: "entry" }, columns: [
      column("id", 1, true), column("parent_id"), { ...column("note", 0, false, "((N'대기'))"), declared_type: "nvarchar(40)" },
      column("computed", 0, true),
    ], foreign_keys: [foreign], indexes: [
      { name: "ix_note", unique: false, columns: [{ column: "note", descending: true }], where_sql: "([note] IS NOT NULL)" },
    ], constraints: [{ kind: "check", name: "ck_entry", expression: "([note] IS NOT NULL)" }] },
    { name: "2", source: { schema: "archive", name: "parent" }, columns: [column("id", 1, true)], foreign_keys: [] },
  ];
  const load = () => toImportedModel(prepareModelImport(tables, indexSchemaDiagram(tables).relationships,
    new Set(tables.map(table => table.name))), "Live", "sql_server");
  const baseline = load();
  const common = load();
  const current = structuredClone(common);
  const root = current.entities[0];
  const [entry] = baseline.entities;
  root.columns[2].data_type = "[NVARCHAR] (40)";
  root.columns[2].default_sql = "n'대기'";
  root.indexes[0].where_sql = "[note] is not null";
  root.constraints[0].expression = "[note] IS NOT NULL";
  baseline.entities[1].columns[0].data_type = "bigint";
  const live = { schema: "dbo", blockedAdds: new Set(), keyNamesKnown: true, limitedCatalog: true, common,
    indexes: new Map([[entry.id, { create: false, drop: false, occupied: new Set(["ix_special"]) }]]),
    sqlServerCoverage: { visibleDefinitions: new Set([entry.id]), knownConstraints: new Set([entry.id]),
      unknownColumns: new Map([[entry.id, new Set(["computed"])]]), unknownPrimaryKeys: new Set() } };
  const compare = () => compareSchemaModels(baseline, current, { sameModel: false, live });
  assert.equal(compare().unchanged, 1);
  assert.equal(compare().matches.length, 2);

  root.columns[2].default_sql = "N'초안'";
  entry.columns[2].default_sql = "((N'서버'))";
  entry.columns[2].comment = "DB에서 작성한 메모";
  entry.columns[3].required = false;
  baseline.relationships[0].on_delete = "SET NULL";
  root.indexes.push({ ...root.indexes[0], id: "modeled-hidden-index", name: "ix_special" });
  current.entities.push({ ...root, id: "not-visible", name: "unknown_table" });
  const compared = compare();
  assert.equal(compared.differences.some(item => item.name === "archive.parent"), false);
  assert.equal(compared.differences.find(item => item.name === "dbo.unknown_table").catalogUnknown, true);
  const members = compared.differences.find(item => item.name === "dbo.entry").members;
  const byName = name => members.find(member => member.name === name);
  assert.equal(byName("note").origin.kind, "conflict");
  assert.ok(byName("note").merge);
  assert.equal(byName("computed").origin.kind, "uncertain");
  assert.equal(byName("computed").merge, undefined);
  assert.equal(byName("ix_special").origin.kind, "uncertain");
  assert.equal(byName("ix_special").merge, undefined);
  const link = members.find(member => member.category === "관계");
  assert.equal(link.origin.kind, "database");
  const result = mergeSchemaModel(current, baseline, compared.matches, [byName("note").merge, link.merge]);
  assert.equal(result.document.entities[0].columns[2].default_sql, "((N'서버'))");
  assert.equal(result.document.entities[0].columns[2].comment, "DB에서 작성한 메모");
  assert.equal(result.document.relationships[0].target, current.entities[1].id);
  assert.equal(result.document.relationships[0].on_delete, "SET NULL");
});

test("compares Oracle catalog names exactly and merges selected verified definitions", () => {
  const tables = [
    { name: "1", source: { schema: "BILLING", name: "Invoice" },
      columns: [column("ID", 1, true), column("ParentId"), { ...column("Memo"), comment: "원본" }, column("MEMO")],
      foreign_keys: [{ ...foreignKey(1, 0, "3", "ParentId", "ID"), on_update: "NO ACTION" }],
      indexes: [{ name: "IxMemo", unique: false, columns: [{ column: "Memo", descending: false }] }],
      constraints: [{ kind: "check", name: "CK_INVOICE", expression: '"ID" > 0' }] },
    { name: "2", source: { schema: "BILLING", name: "INVOICE" }, columns: [column("ID", 1, true)], foreign_keys: [] },
    { name: "3", source: { schema: "ARCHIVE", name: "Parent" }, columns: [column("ID", 1, true)], foreign_keys: [] },
  ];
  const index = indexSchemaDiagram(tables, name => name);
  const load = () => toImportedModel(prepareModelImport(tables, index.relationships, new Set(tables.map(table => table.name))), "Oracle", "oracle");
  const baseline = load();
  const common = load();
  const current = structuredClone(common);
  const [invoice, sibling, parent] = baseline.entities;
  delete current.entities[1].schema;
  sibling.columns[0].data_type = "NUMBER(4,0)";
  current.entities[1].columns[0].data_type = "number (4)";
  invoice.columns[2].comment = "DB 메모";
  current.entities[0].columns[2].comment = "모델 메모";
  invoice.columns[3].required = true;
  invoice.indexes[0].columns[0].descending = true;
  invoice.constraints[0].expression = '"ID" > 1';
  baseline.relationships[0].on_delete = "SET NULL";
  parent.columns[0].data_type = "NUMBER(12)";
  current.entities.push({ id: "unseen", schema: "BILLING", name: "Missing",
    columns: [{ ...current.entities[0].columns[0], id: "unseen-id" }] });
  const compared = compareSchemaModels(baseline, current, { sameModel: false, live: {
    schema: "BILLING", blockedAdds: new Set(), limitedCatalog: true, keyNamesKnown: true, common,
    indexes: new Map([[invoice.id, { create: false, drop: false, occupied: new Set() }]]),
    oracleCoverage: { unknownPrimaryKeys: new Set(), knownConstraints: new Set([invoice.id]),
      unknownColumns: new Map([[invoice.id, new Set(["MEMO"])]]), },
  } });
  assert.equal(compared.unchanged, 1);
  assert.ok(compared.matches.some(match => match.baseline === sibling.id && match.current === current.entities[1].id));
  assert.equal(compared.differences.some(item => item.name.includes("ARCHIVE")), false);
  assert.equal(compared.differences.find(item => item.name.includes("Missing")).catalogUnknown, true);
  const item = compared.differences.find(item => item.id.includes(invoice.id));
  const byName = name => item.members.find(member => member.name === name);
  assert.equal(byName("Memo").origin.kind, "conflict");
  assert.equal(byName("MEMO").origin.kind, "uncertain");
  assert.equal(byName("MEMO").merge, undefined);
  assert.ok(item.members.every(member => !member.change));
  const link = item.members.find(member => member.category === "관계");
  const rules = item.members.find(member => member.category === "제약");
  assert.equal(link.origin.kind, "database");
  const { document } = mergeSchemaModel(current, baseline, compared.matches, [byName("Memo").merge, byName("IxMemo").merge, rules.merge, link.merge]);
  assert.equal(document.entities[0].columns[2].comment, "DB 메모");
  assert.equal(document.entities[0].columns[3].required, false);
  assert.equal(document.entities[0].constraints[0].expression, '"ID" > 1');
  assert.equal(document.entities[0].indexes[0].columns[0].descending, true);
  assert.equal(document.relationships[0].target, current.entities[2].id);
  assert.equal(document.relationships[0].on_delete, "SET NULL");
});

test("selects Oracle DDL in the owned schema and protects occupied names and FK indexes", () => {
  const tables = [{ name: "1", source: { schema: "APP", name: "Orders" },
    columns: [column("ID", 1, true), column("NOTE", 0, false, "'old'")], foreign_keys: [],
    indexes: [{ name: "IX_FK", unique: false, columns: [{ column: "NOTE", descending: false }] }] }];
  const baseline = toImportedModel(prepareModelImport(tables, indexSchemaDiagram(tables).relationships, new Set(["1"])), "Live", "oracle");
  const current = structuredClone(baseline);
  const [entity] = current.entities;
  entity.columns[1].default_sql = "'new'";
  entity.columns.push({ id: "extra", name: "EXTRA", data_type: "NUMBER", primary_key: false, required: false },
    { id: "hidden", name: "HIDDEN", data_type: "NUMBER", primary_key: false, required: false });
  entity.indexes[0].columns[0].descending = true;
  current.entities.push({ ...entity, id: "received", name: "Received" }, { ...entity, id: "shadowed", name: "UsedName" });
  const compared = compareSchemaModels(baseline, current, { sameModel: false, live: {
    schema: "APP", blockedAdds: new Set(), limitedCatalog: true,
    oracleCoverage: { unknownPrimaryKeys: new Set(), unknownColumns: new Map(), knownConstraints: new Set(),
      occupiedNames: new Set(["Orders", "UsedName"]), changeableTables: new Set([baseline.entities[0].id]),
      hiddenColumns: new Map([[baseline.entities[0].id, new Set(["HIDDEN"])]]), },
    indexes: new Map([[baseline.entities[0].id, { create: true, drop: true, occupied: new Set(["IX_FK"]), protectedNames: new Set(["IX_FK"]) }]]),
  } });
  const operations = compared.differences.flatMap(item => [item.create?.operation, ...item.members.map(member => member.change?.operation)]).filter(Boolean);
  assert.deepEqual(operations.sort(), ["add_column", "change_default", "create_table"]);
  assert.equal(compared.differences.find(item => item.name.includes("UsedName")).catalogUnknown, true);
});

test("selects SQL Server DDL only for confirmed catalog shapes and unused names", () => {
  const tables = [{ name: "41", source: { schema: "dbo", name: "entry" }, columns: [
    { ...column("note", 0, false, "((N'대기'))"), declared_type: "nvarchar(40)" },
  ], foreign_keys: [], indexes: [
    { name: "ix_keep", unique: false, columns: [{ column: "note", descending: false }] },
  ] }];
  const baseline = toImportedModel(prepareModelImport(tables, indexSchemaDiagram(tables).relationships, new Set(["41"])), "Live", "sql_server");
  const current = structuredClone(baseline);
  const [entry] = current.entities;
  entry.columns[0].default_sql = "N'검토'";
  entry.columns.push({ id: "status", name: "status", data_type: "nvarchar(20)", primary_key: false, required: false });
  entry.indexes[0].columns[0].descending = true;
  entry.indexes.push({ id: "candidate", name: "ix_status", unique: false, columns: [{ column: "status", descending: false }] });
  current.entities.push({ id: "new", name: "new_table", columns: [{ ...entry.columns[0], id: "new-field" }] },
    { id: "collision", name: "Saved_View", columns: [{ ...entry.columns[0], id: "view-field" }] });
  const live = { schema: "dbo", blockedAdds: new Set(), limitedCatalog: true, blockedDefaults: new Map(),
    indexes: new Map([[entry.id, { create: true, drop: true, occupied: new Set(["ix_keep"]), protectedNames: new Set(["ix_keep"]) }]]),
    sqlServerCoverage: { visibleDefinitions: new Set([entry.id]), knownConstraints: new Set([entry.id]),
      unknownColumns: new Map(), unknownPrimaryKeys: new Set(), changeableTables: new Set([entry.id]),
      creationScopes: new Map([["dbo", new Set(["entry", "saved_view"])]]) } };
  const result = compareSchemaModels(baseline, current, { sameModel: false, live });
  const changed = result.differences.find(item => item.name === "dbo.entry");
  const byName = name => changed.members.find(member => member.name === name);
  assert.equal(byName("note").change.operation, "change_default");
  assert.equal(byName("status").change.operation, "add_column");
  assert.equal(byName("ix_status").change.operation, "set_index");
  assert.equal(byName("ix_keep").change, undefined);
  assert.equal(result.differences.find(item => item.id === JSON.stringify([null, "new"])).create.operation, "create_table");
  const blocked = result.differences.find(item => item.id === JSON.stringify([null, "collision"]));
  assert.equal(blocked.create, undefined);
  assert.equal(blocked.catalogUnknown, true);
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
  assert.deepEqual(change.members, [{ category: "엔터티", name: "이름", before: "Entry", after: "EntryArchive",
    merge: { kind: "identity", baseline: baseline.entities[0].id, current: renamed.entities[0].id } }]);
});

test("infers one-to-one from a full unique key and reports losing the referenced unique key", () => {
  const tables = [
    { name: "child", columns: [column("parent_part"), column("parent_tenant")],
      indexes: [{ name: "uq_reference", unique: true, columns: [{ column: "parent_tenant" }, { column: "parent_part" }] }],
      foreign_keys: [foreignKey(0, 0, "parent", "parent_part", "part"), foreignKey(0, 1, "parent", "parent_tenant", "tenant")] },
    { name: "parent", columns: [column("id", 1), column("tenant"), column("part")],
      constraints: [{ kind: "unique", name: "uq_parts", columns: ["tenant", "part"] }], foreign_keys: [], unmodeled_unique_keys: 1 },
  ];
  const prepare = () => prepareModelImport(tables, indexSchemaDiagram(tables).relationships, new Set(["child", "parent"]));
  const source = prepare();
  assert.equal(source.unmodeledUniqueKeys, 1);
  const current = toImportedModel(source, "Unique references", "sqlite");
  assert.equal(current.relationships[0].cardinality, "one_to_one");
  assert.equal(current.relationships[0].identifying, false);
  tables[0].indexes[0].where_sql = "parent_part IS NOT NULL";
  assert.equal(toImportedModel(prepare(), "Partial index", "sqlite").relationships[0].cardinality, "many_to_one");
  const baseline = structuredClone(current);
  baseline.entities[1].constraints = [];
  const comparison = compareSchemaModels(baseline, current, { sameModel: true });
  const change = comparison.differences.flatMap(entry => entry.members).find(member => member.category === "제약").merge;
  const merged = mergeSchemaModel(current, baseline, comparison.matches, [change]);
  assert.match(merged.warnings[0], /참조 열에 해당하는 기본 키 또는 UNIQUE 키가 사라졌습니다/);
});

test("compares the observed UNIQUE constraints and merges them without replacing model CHECK rules", () => {
  const importTable = (engine, keys) => toImportedModel(prepareModelImport([{
    name: "parent", columns: [column("id", 1), column("part"), column("tenant")], foreign_keys: [], constraints: keys,
  }], new Map(), new Set(["parent"])), "Unique comparison", engine);
  for (const engine of ["sqlite", "postgres"]) {
    const database = importTable(engine, [{ kind: "unique", name: "uq_parent_part", columns: ["part"] }]);
    const common = importTable(engine, []);
    const current = importTable(engine, [
      { kind: "unique", name: "uq_model_tenant", columns: ["tenant"] }, { kind: "check", expression: "tenant > 0" },
    ]);
    const live = { common, blockedAdds: new Set(), knownUniqueConstraints: new Set([database.entities[0].id]) };
    const compare = keys => compareSchemaModels(database, current, { sameModel: false, live: { ...live, knownUniqueConstraints: keys } });
    const result = compare(live.knownUniqueConstraints);
    const [change] = result.differences[0].members;
    assert.equal(change.origin.kind, "conflict");
    assert.match(change.before, /uq_parent_part/);
    assert.match(change.after, /uq_model_tenant/);
    assert.equal(change.change, undefined);
    const merged = mergeSchemaModel(current, database, result.matches, [change.merge]);
    const [entity] = merged.document.entities;
    assert.deepEqual(entity.constraints.map(({ id, ...rule }) => rule), [
      { kind: "check", expression: "tenant > 0" }, { kind: "unique", name: "uq_parent_part", columns: [entity.columns[1].id] },
    ]);
    assert.equal(compare(new Set()).differences.length, 0);
  }
});

test("compares and merges existing SQLite indexes individually", () => {
  const table = { name: "entry", columns: [column("id", 1), column("score")], foreign_keys: [], unmodeled_indexes: 1,
    indexes: [
      { name: "entry_replace", unique: false, columns: [{ column: "score", descending: false }], where_sql: "score > 0" },
      { name: "entry_remove", unique: false, columns: [{ column: "id", descending: false }] },
    ] };
  const imported = prepareModelImport([table], new Map(), new Set(["entry"]));
  assert.equal(imported.unmodeledIndexes, 1);
  const baseline = toImportedModel(imported, "Existing indexes", "sqlite");
  const [existing] = baseline.entities;
  const model = structuredClone(baseline);
  const [target] = model.entities;
  target.indexes[0].where_sql = "score>0";
  const live = { blockedAdds: new Set(), indexes: new Map([[existing.id, {
    create: true, drop: true, occupied: new Set(["entry", "entry_replace", "entry_remove", "entry_expression"]),
  }]]) };
  const compare = () => compareSchemaModels(baseline, model, { sameModel: false, live });
  assert.equal(compare().unchanged, 1);
  target.indexes[0].columns[0].descending = true;
  target.indexes.pop();
  target.indexes.push({ id: "new-index", name: "entry_add", unique: false, columns: [{ column: target.columns[1].id, descending: false }] });
  target.indexes.push({ ...target.indexes[1], id: "occupied-name", name: "entry_expression" });
  const result = compare();
  const members = new Map(result.differences[0].members.map(member => [member.name, member]));
  assert.deepEqual(members.get("entry_replace").change, { operation: "set_index", entity: target.id, index: target.indexes[0].id, replace: true });
  assert.deepEqual(members.get("entry_remove").change, { operation: "drop_index", entity: target.id, name: "entry_remove" });
  assert.equal(members.get("entry_add").change.replace, false);
  assert.equal(members.get("entry_expression").change, undefined);
  assert.equal(members.get("entry_expression").merge, undefined);
  const merged = mergeSchemaModel(model, baseline, result.matches, [members.get("entry_replace").merge, members.get("entry_remove").merge]);
  assert.deepEqual(merged.document.entities[0].indexes.map(index => index.name).sort(), ["entry_add", "entry_expression", "entry_remove", "entry_replace"]);
  assert.equal(merged.document.entities[0].indexes.find(index => index.name === "entry_replace").columns[0].descending, false);
});

test("compares PostgreSQL index predicates and keeps protected indexes read-only", () => {
  const [id, label] = [{ ...column("id", 1), declared_type: "integer" }, { ...column("label"), declared_type: "text" }];
  const table = { name: "1", source: { schema: "app", name: "entry" }, columns: [id, label], foreign_keys: [], indexes: [
    { name: "ix_filter", unique: false, columns: [{ column: "id", descending: true }], where_sql: "(label <> 'Archived'::text)" },
    { name: "Ix_FK", unique: true, columns: [{ column: "id", descending: false }] },
  ] };
  const baseline = toImportedModel(prepareModelImport([table], new Map(), new Set(["1"])), "PostgreSQL indexes", "postgres");
  const model = structuredClone(baseline);
  const entity = model.entities[0];
  const [filter] = entity.indexes;
  filter.where_sql = "((label<>'Archived'))";
  const compare = () => compareSchemaModels(baseline, model, { sameModel: false, live: { blockedAdds: new Set(),
    indexes: new Map([[baseline.entities[0].id, { create: true, drop: true, occupied: new Set(["ix_filter", "Ix_FK"]),
      protectedNames: new Set(["Ix_FK"]) }]]) } });
  assert.equal(compare().unchanged, 1);
  filter.where_sql = "label <> 'archived'";
  entity.indexes.pop();
  entity.indexes.push({ id: "lowercase-index", name: "ix_fk", unique: false, columns: [{ column: entity.columns[0].id, descending: false }] });
  const differences = new Map(compare().differences[0].members.map(member => [member.name, member]));
  assert.equal(differences.get("ix_filter").change.replace, true);
  assert.match(differences.get("Ix_FK").before, /교체·삭제 제한/);
  assert.equal(differences.get("Ix_FK").change, undefined);
  assert.equal(differences.get("Ix_FK").merge.kind, "index");
  assert.equal(differences.get("ix_fk").change.replace, false);
});

test("compares MySQL and MariaDB index names without dropping modeled unique constraints", () => {
  for (const engine of ["mysql", "maria_db"]) {
    const table = { name: "app.entry", source: { schema: "app", name: "entry" }, columns: [column("id"), column("code")], foreign_keys: [],
      indexes: [
        { name: "CodeUnique", unique: true, columns: [{ column: "code", descending: false }] },
        { name: "OLDkey", unique: false, columns: [{ column: "id", descending: false }] },
        { name: "FkHelper", unique: false, columns: [{ column: "code", descending: false }] },
      ] };
    const baseline = toImportedModel(prepareModelImport([table], new Map(), new Set(["app.entry"])), "Existing indexes", engine);
    const model = structuredClone(baseline);
    const current = model.entities[0];
    current.constraints = [{ id: "unique", kind: "unique", columns: [current.columns[1].id] }];
    current.indexes = [{ ...current.indexes[1], name: "oldkey", columns: [{ column: current.columns[0].id, descending: true }] }];
    const result = compareSchemaModels(baseline, model, { sameModel: false, live: { schema: "app", blockedAdds: new Set(),
      indexes: new Map([[baseline.entities[0].id, { create: true, drop: true, occupied: new Set(["codeunique", "oldkey", "fkhelper"]),
        protectedNames: new Set(["fkhelper"]) }]]) } });
    const differences = new Map(result.differences[0].members.map(member => [member.name, member]));
    assert.equal(differences.has("CodeUnique"), false);
    assert.equal(differences.get("oldkey").change.replace, true);
    assert.equal(differences.get("FkHelper").change, undefined);
  }
});

test("imports and merges table constraints using the receiving column IDs", () => {
  const table = { name: "Line", columns: [column("order_id"), column("slot")], foreign_keys: [], constraints: [
    { kind: "unique", name: "line_slot_key", columns: ["order_id", "slot"] },
    { kind: "check", name: "positive_slot", expression: "slot > 0" },
  ] };
  const load = value => toImportedModel(prepareModelImport([value], new Map(), new Set([value.name])), "Fixture", "sqlite");
  const donor = load(table);
  const target = load({ ...table, constraints: undefined });
  const result = compareSchemaModels(donor, target, { sameModel: false });
  const constraint = result.differences[0].members.find(member => member.merge?.kind === "constraints");
  assert.match(constraint.before, /UNIQUE \(order_id, slot\)/);
  assert.match(constraint.before, /CHECK \(slot > 0\)/);
  const merged = mergeSchemaModel(target, donor, result.matches, [constraint.merge]).document;
  assert.deepEqual(merged.entities[0].constraints[0].columns, target.entities[0].columns.map(column => column.id));
  assert.equal(merged.entities[0].constraints[1].expression, "slot > 0");
  assert.equal(compareSchemaModels(donor, merged, { sameModel: false }).unchanged, 1);

  const empty = { ...target, entities: [] };
  const newEntity = compareSchemaModels(donor, empty, { sameModel: false });
  const copied = mergeSchemaModel(empty, donor, newEntity.matches, [newEntity.differences[0].merge]).document.entities[0];
  assert.deepEqual(copied.constraints[0].columns, copied.columns.map(column => column.id));
  assert.notEqual(copied.constraints[0].id, donor.entities[0].constraints[0].id);
});

test("compares the identity mode and keeps generated columns out of simple ALTER operations", () => {
  const table = { name: "ids", columns: [{ ...column("id", 1, true), identity: "always" }], foreign_keys: [] };
  const baseline = toImportedModel(prepareModelImport([table], new Map(), new Set(["ids"])), "Fixture", "postgres");
  assert.equal(baseline.entities[0].columns[0].identity, "always");
  const current = structuredClone(baseline);
  current.entities[0].columns[0].identity = "by_default";
  current.entities[0].columns.push({ id: "counter", name: "counter", data_type: "integer", required: false, primary_key: false, identity: "by_default" });
  const comparison = compareSchemaModels(baseline, current, { sameModel: false, live: { blockedAdds: new Set() } });
  const [identity, added] = comparison.differences[0].members;
  assert.match(identity.before, /항상 생성/);
  assert.match(identity.after, /자동 증가/);
  assert.equal(identity.change, undefined);
  assert.equal(added.change, undefined);
});

test("imports and merges index order, uniqueness, and its predicate with remapped columns", () => {
  const table = { name: "entries", columns: [column("label"), column("sort_key")], foreign_keys: [], indexes: [{
    name: "idx_order", unique: true, where_sql: "sort_key > 0",
    columns: [{ column: "sort_key", descending: true }, { column: "label", descending: false }],
  }] };
  const load = source => toImportedModel(prepareModelImport([source], new Map(), new Set([source.name])), "Fixture", "sqlite");
  const donor = load(table);
  const target = load({ ...table, indexes: undefined });
  const comparison = compareSchemaModels(donor, target, { sameModel: false });
  const change = comparison.differences[0].members.find(member => member.merge?.kind === "indexes");
  assert.match(change.before, /UNIQUE \(sort_key DESC, label ASC\) WHERE sort_key > 0/);
  const merged = mergeSchemaModel(target, donor, comparison.matches, [change.merge]).document;
  assert.deepEqual(merged.entities[0].indexes[0].columns, [
    { column: target.entities[0].columns[1].id, descending: true }, { column: target.entities[0].columns[0].id, descending: false },
  ]);
  assert.equal(compareSchemaModels(donor, merged, { sameModel: false }).unchanged, 1);
});

test("offers creation only for complete SQLite main tables with available names", () => {
  const database = { format: 2, name: "Database", kind: "physical", engine: "sqlite", entities: [], relationships: [] };
  const entity = (name, schema) => ({ id: name, name, schema, columns: [{ id: `id-${name}`, name: "id",
    data_type: "INTEGER", required: false, primary_key: true }] });
  const model = { ...database, name: "Model", entities: [entity("Available", "MAIN"), entity("TAKEN"), entity("Transient", "temp"),
    entity("sqlite_internal"), { ...entity("Unfinished"), columns: [] }] };
  const options = { sameModel: false, live: { blockedAdds: new Set(), sqliteOccupiedNames: new Set(["taken"]) } };
  assert.deepEqual(compareSchemaModels(database, model, options).differences.flatMap(item => item.create ? [item.create] : []),
    [{ operation: "create_table", entity: "Available" }]);
  assert.equal(compareSchemaModels(database, model, { sameModel: false }).differences.some(item => item.create), false);
});

test("offers PostgreSQL creation only for names available in writable comparison schemas", () => {
  const database = { format: 2, name: "Database", kind: "physical", engine: "postgres", entities: [], relationships: [] };
  const entity = (name, schema) => ({ id: `${schema}.${name}`, name, schema, columns: [{ id: `${schema}.${name}.id`, name: "id",
    data_type: "integer", required: true, primary_key: true }] });
  const model = { ...database, name: "Model", entities: [entity("Item", "catalog"), entity("item", "catalog"), entity("missing", "archive")] };
  const options = { sameModel: false, live: { blockedAdds: new Set(), limitedCatalog: true,
    postgresCreationScopes: new Map([["catalog", new Set(["item"])]]), common: database } };
  const differences = compareSchemaModels(database, model, options).differences;
  assert.deepEqual(differences.flatMap(item => item.create ? [item.create] : []), [{ operation: "create_table", entity: "catalog.Item" }]);
  assert.equal(differences.find(item => item.create?.entity === "catalog.Item").members[0].origin.kind, "model");
  assert.equal(differences.find(item => item.name === "catalog.item").members[0].origin.kind, "uncertain");
});

test("merges related entities from another document and remaps references without replacing the current draft", () => {
  const baselineTables = [{ name: "Parent", columns: [column("id", 1)], foreign_keys: [] },
    { name: "Child", columns: [column("parent_ref")], foreign_keys: [foreignKey(0, 0, "Parent", "parent_ref", "id")] }];
  const make = tables => toImportedModel(prepareModelImport(tables, indexSchemaDiagram(tables).relationships, new Set(tables.map(table => table.name))), "Fixture", "sqlite");
  const baseline = make(baselineTables);
  const current = make([{ name: "Child", columns: [column("parent_ref"), column("memo")], foreign_keys: [] }]);
  const compare = compareSchemaModels(baseline, current, { sameModel: false });
  const parent = compare.differences.find(item => item.name === "Parent").merge;
  const relation = compare.differences.find(item => item.name === "Child").members.find(item => item.category === "관계").merge;
  assert.throws(() => mergeSchemaModel(current, baseline, compare.matches, [relation]), /엔터티를 함께/);
  const { document } = mergeSchemaModel(current, baseline, compare.matches, [relation, parent]);
  const [child, copied] = document.entities;
  assert.equal(child.id, current.entities[0].id);
  assert.deepEqual(child.columns.map(column => column.name), ["parent_ref", "memo"]);
  assert.notEqual(copied.id, baseline.entities[0].id);
  assert.deepEqual(document.relationships[0].fields, [{ source: child.columns[0].id, target: copied.columns[0].id }]);
  assert.equal(document.relationships[0].on_delete, "CASCADE");
  assert.equal(current.relationships.length, 0);
});

test("compares stored comments and keeps model comments when merging a live column", () => {
  const tables = [{ name: "Entry", columns: [column("notes")], foreign_keys: [] }];
  const baseline = toImportedModel(prepareModelImport(tables, indexSchemaDiagram(tables).relationships, new Set(["Entry"])), "Fixture", "sqlite");
  const current = structuredClone(baseline);
  const [notes] = current.entities[0].columns;
  notes.comment = "For the next review";
  const stored = compareSchemaModels(baseline, current, { sameModel: true });
  assert.match(stored.differences[0].members[0].after, /For the next review/);
  const live = { sameModel: false, live: { blockedAdds: new Set() } };
  assert.equal(compareSchemaModels(baseline, current, live).differences.length, 0);
  notes.required = true;
  const result = compareSchemaModels(baseline, current, live);
  const merged = mergeSchemaModel(current, baseline, result.matches, [result.differences[0].members[0].merge]);
  assert.equal(merged.document.entities[0].columns[0].required, false);
  assert.equal(merged.document.entities[0].columns[0].comment, "For the next review");
});

test("keeps key membership atomic and requires the removal of relationships that use deleted fields", () => {
  const tables = [{ name: "Parent", columns: [column("id", 1), column("scope")], foreign_keys: [] },
    { name: "Child", columns: [column("parent_ref")], foreign_keys: [foreignKey(0, 0, "Parent", "parent_ref", "id")] }];
  const current = toImportedModel(prepareModelImport(tables, indexSchemaDiagram(tables).relationships, new Set(["Parent", "Child"])), "Fixture", "sqlite");
  const baseline = structuredClone(current);
  baseline.entities[0].columns[1].primary_key = true;
  baseline.entities[0].columns[1].primary_key_position = 1;
  baseline.entities[0].columns.shift();
  baseline.relationships = [];
  const compare = compareSchemaModels(baseline, current, { sameModel: true });
  const choices = compare.differences.flatMap(item => item.members.flatMap(member => member.merge ? [member.merge] : []));
  const remove = choices.find(change => change.kind === "column");
  const primary = choices.find(change => change.kind === "primary_key");
  assert.throws(() => mergeSchemaModel(current, baseline, compare.matches, [remove]), /기본 키 구성/);
  assert.throws(() => mergeSchemaModel(current, baseline, compare.matches, [remove, primary]), /관계 변경/);
  const { document } = mergeSchemaModel(current, baseline, compare.matches, choices);
  assert.deepEqual(document.entities[0].columns.map(column => [column.name, column.primary_key_position]), [["scope", 1]]);
  assert.deepEqual(document.relationships, []);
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

test("ignores PostgreSQL's implicit text cast when comparing a live default", () => {
  const tables = [{
    name: "7", source: { schema: "report", name: "item" }, foreign_keys: [],
    columns: [{ ...column("status", 0, false, "'ready''s'::text"), declared_type: "text" }],
  }];
  const preview = prepareModelImport(tables, indexSchemaDiagram(tables).relationships, new Set(["7"]));
  const baseline = toImportedModel(preview, "Fixture", "postgres");
  const draft = structuredClone(baseline);
  const [field] = draft.entities[0].columns;
  const options = { sameModel: false, live: { blockedAdds: new Set() } };
  field.default_sql = "'ready''s'";
  assert.equal(compareSchemaModels(baseline, draft, options).differences.length, 0);
  field.default_sql = "'ready''s'::varchar(1)";
  assert.equal(compareSchemaModels(baseline, draft, options).differences[0].members[0].change.operation, "change_default");
});

test("imports and merges named keys while preserving names across SQLite catalog comparisons", () => {
  const tables = [
    { name: "Parent", columns: [column("id", 1)], primary_key_name: "pk_parent", foreign_keys: [] },
    { name: "Child", columns: [column("parent_id")], foreign_keys: [{ ...foreignKey(1, 0, "Parent", "parent_id", "id"), name: "fk_child" }] },
  ];
  const imported = toImportedModel(prepareModelImport(tables, indexSchemaDiagram(tables).relationships, new Set(["Parent", "Child"])), "Named keys", "sqlite");
  assert.equal(imported.entities[0].primary_key_name, "pk_parent");
  assert.equal(imported.relationships[0].name, "fk_child");
  const current = structuredClone(imported);
  current.entities[0].primary_key_name = "old_parent_key";
  current.relationships[0].name = "old_child_key";
  const comparison = compareSchemaModels(imported, current, { sameModel: true });
  assert.deepEqual(comparison.differences.map(item => item.members.map(member => [member.before, member.after])), [
    [["pk_parent · id", "old_parent_key · id"]],
    [["fk_child · N:1 · 비식별 · 선택 · 삭제 CASCADE · 갱신 RESTRICT", "old_child_key · N:1 · 비식별 · 선택 · 삭제 CASCADE · 갱신 RESTRICT"]],
  ]);
  const changes = comparison.differences.flatMap(item => item.members.map(member => member.merge));
  const { document } = mergeSchemaModel(current, imported, comparison.matches, changes);
  assert.equal(document.entities[0].primary_key_name, "pk_parent");
  assert.equal(document.relationships[0].name, "fk_child");
  assert.equal(compareSchemaModels(imported, current, { sameModel: false, live: { blockedAdds: new Set() } }).differences.length, 0);
});

test("compares database and model edits against the same stored schema", () => {
  const tables = [
    { name: "entry", columns: [column("status", 0, false, "'ready'"), column("title"), column("code", 1), column("parent_id")],
      foreign_keys: [foreignKey(1, 0, "parent", "parent_id", "id")] },
    { name: "parent", columns: [column("id", 1)], foreign_keys: [] },
  ];
  const load = () => toImportedModel(prepareModelImport(tables, indexSchemaDiagram(tables).relationships, new Set(["entry", "parent"])), "Fixture", "sqlite");
  const common = load();
  const database = load();
  const draft = structuredClone(common);
  const [db] = database.entities;
  const [edited] = draft.entities;
  db.columns[0].default_sql = "'archived'";
  db.columns[1].required = true;
  db.columns[1].primary_key = true;
  db.columns[2].primary_key = false;
  database.relationships[0].on_delete = "NO ACTION";
  edited.columns[0].default_sql = "'active'";
  edited.columns[0].primary_key = true;
  edited.columns[2].primary_key = false;
  edited.columns.splice(2, 0, { id: "notes", name: "notes", data_type: "TEXT", required: false, primary_key: false });
  draft.relationships[0].on_delete = "SET NULL";
  const live = { blockedAdds: new Set(), common };
  const [entry] = compareSchemaModels(database, draft, { sameModel: false, live }).differences;
  assert.deepEqual(entry.members.map(({ name, origin }) => [name, origin.kind]), [
    ["구성과 순서", "conflict"], ["status", "conflict"], ["title", "database"], ["notes", "model"], ["→ parent (parent_id → id)", "conflict"],
  ]);
  assert.equal(entry.members[0].origin.common, "code");
  assert.match(entry.members[1].origin.common, /기본값 'ready'/);
  assert.equal(entry.members[3].origin.common, null);
  edited.columns[0].default_sql = "'archived'";
  assert.ok(!compareSchemaModels(database, draft, { sameModel: false, live }).differences[0].members.some(item => item.name === "status"));
});

test("leaves live differences uncertain when table access or a default is unverified", () => {
  const tables = [{ name: "entry", columns: [column("status", 0, false, "'ready'")], foreign_keys: [] }];
  const load = () => toImportedModel(prepareModelImport(tables, indexSchemaDiagram(tables).relationships, new Set(["entry"])), "Fixture", "postgres");
  const common = load();
  const current = load();
  const database = load();
  current.entities[0].columns[0].default_sql = "'edited'";
  delete database.entities[0].columns[0].default_sql;
  const live = { blockedAdds: new Set(), common, limitedCatalog: true,
    omittedDefaults: new Map([[database.entities[0].id, new Set(["status"])]]) };
  assert.equal(compareSchemaModels(database, current, { sameModel: false, live }).differences[0].members[0].origin.kind, "uncertain");
  assert.equal(compareSchemaModels({ ...database, entities: [] }, current, { sameModel: false, live }).differences[0].members[0].origin.kind, "uncertain");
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
