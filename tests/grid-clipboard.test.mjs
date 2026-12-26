import { strict as assert } from "node:assert";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { encodeGridClipboard as encode } from "../src/gridClipboard.ts";

const sqlite = { engine: "sqlite", table: '주문."내역' };
const postgres = { engine: "postgres", schema: '원"본', table: "결과.내역" };
const cell = (kind, value) => ({ kind, value, textual: kind === "text" });
const pg = (dataType, value) => ({ dataType, value, textual: dataType === "text" });

test("SQLite JSON uses the v1 positional export envelope, including duplicate aliases", () => {
  const columns = ["v", "v", "x", "x", "금액", ""];
  const row = [cell("integer", "9223372036854775807"), cell("text", "001"), cell("null", null), cell("text", ""),
    cell("real", "0.010000000000000002"), cell("real", "-inf")];
  assert.deepEqual(JSON.parse(encode("json", columns, [row], sqlite)), {
    format: "stackport.sqlite-results", version: 1, columns,
    rows: [[{ integer: "9223372036854775807" }, "001", null, "", { real: "0.010000000000000002" }, { real: "-inf" }]],
  });
});

test("PostgreSQL JSON preserves server text, bytea forms, data types and numeric tokens inside JSON", () => {
  const columns = ["금액", "금액", "x", "y", "값"];
  const types = ["int8", "numeric(35,8)", "jsonb", "bytea", "boolean"];
  const rows = [
    ["9007199254740993", "-123456789012345678.12345678", '{"id":9007199254740993}', "\\x00ff", "true"],
    [null, "Infinity", '{"n":1.2345678901234e50}', "A\\377\\\\", "f"],
  ];
  const values = rows.map(row => row.map((value, i) => pg(types[i], value)));
  assert.deepEqual(JSON.parse(encode("json", columns, values, postgres)), {
    format: "stackport.postgres-results", version: 1, rows,
    columns: columns.map((name, i) => ({ name, data_type: types[i] })),
  });
});

test("SQLite INSERT round trips odd identifiers, apparent SQL, line endings and 64-bit values", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec('CREATE TABLE "주문.""내역" ("select", "이""름", "a.b", "x", "y"); CREATE TABLE untouched (k);');
    const before = "O'Brien'); DROP TABLE untouched; --\\경로\r\n" + "한글\t😀\n'끝'\r";
    const rows = [
      [cell("integer", "9007199254740993"), cell("text", before), cell("text", "001"), cell("real", "12"), cell("null", null)],
      [cell("integer", "-9223372036854775808"), cell("text", ""), cell("text", "\n".repeat(4096)), cell("real", "0.1"), cell("text", "NULL")],
    ];
    const sql = encode("sql", ["select", '이"름', "a.b", "x", "y"], rows, sqlite);
    // Simulate a trip through a clipboard which normalizes line endings.
    db.exec(sql.replaceAll(/\r?\n/g, "\r\n"));
    const statement = db.prepare('SELECT *, typeof("x") FROM "주문.""내역" ORDER BY rowid');
    statement.setReadBigInts(true);
    assert.deepEqual(statement.all().map(row => Object.values(row)), [
      [9007199254740993n, before, "001", 12, null, "real"],
      [-9223372036854775808n, "", "\n".repeat(4096), 0.1, "NULL", "real"],
    ]);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM untouched").get().n, 0);
  } finally { db.close(); }
});

test("SQLite REAL preserves binary64 values including subnormals, extreme exponents and infinities", () => {
  const values = [5e-324, -2.2250738585072014e-308, Number.MAX_VALUE, 1.0000000000000002,
    -0, 0, 9007199254740992, 1.2345678901234567e-200, Infinity, -Infinity];
  const source = values.map(value => [cell("real", Object.is(value, -0) ? "-0" : String(value).replace("Infinity", "inf"))]);
  const db = new DatabaseSync(":memory:");
  try {
    db.exec("CREATE TABLE t (v)");
    db.exec(encode("sql", ["v"], source, { engine: "sqlite", table: "t" }));
    const result = db.prepare("SELECT v, typeof(v) AS kind FROM t ORDER BY rowid").all();
    assert.deepEqual(result.map(row => row.v), values);
    assert.ok(result.every(row => row.kind === "real"));
  } finally { db.close(); }
});

test("PostgreSQL INSERT quotes identifiers, literal escapes and NULL without injecting type labels", () => {
  const sql = encode("sql", ["v", "x", 'a"b', "n"], [
    [pg("text", "O'Brien\\x\n\r"), pg("bytea", "\\x00ff"), pg("custom; DROP TABLE t", "x"), pg("int8", null)],
  ], postgres);
  assert.equal(sql, 'INSERT INTO "원""본"."결과.내역" ("v", "x", "a""b", "n") VALUES\n' +
    "(E'O''Brien\\\\x\\n\\r', E'\\\\x00ff', E'x', NULL);");
});

test("invalid typed data, malformed previews and unsafe INSERT names fail before copying", () => {
  const invalid = [
    cell("integer", "9223372036854775808"), cell("integer", "1); SELECT 'private'"),
    cell("real", "1e5000"), cell("real", "-1e-5000"), cell("real", "0 /* private */"), cell("text", "\0private"),
    cell("text", "\ud800"), cell("blob", "[BLOB · 8 bytes]"), cell("integer", null),
    { ...cell("text", "private"), truncated: true }, { ...cell("text", "private"), lossy_text: true },
    pg("bytea", "\\xABC"), pg("bytea", "\\400"), pg("bytea", "\\8"), pg("json", "private"),
    pg("numeric(10,2)", "1;SELECT private"), pg("decimal(5)", "2+3"), pg("smallint", "40000"), pg("bool", "1"),
  ];
  for (const format of ["json", "sql"]) {
    for (const value of invalid) {
      assert.throws(() => encode(format, ["x"], [[value]], "kind" in value ? sqlite : postgres),
        error => error.message.includes("1행 1열") && !error.message.includes("private"));
    }
    assert.throws(() => encode(format, ["x"], [[pg("int8", "1")], [pg("text", "1")]], postgres), /데이터 타입/);
    assert.throws(() => encode(format, ["x"], [[pg("", "private")]], postgres), /데이터 타입/);
    assert.throws(() => encode(format, ["x"], [new Array(1)], sqlite), /원본 값/);
    assert.throws(() => encode(format, ["x"], [[]], sqlite), /열 수/);
    assert.throws(() => encode(format, ["bad\0name"], [[cell("text", "x")]], sqlite), /NUL/);
  }
  assert.throws(() => encode("sql", ["X", "x"], [[cell("integer", "1"), cell("integer", "2")]], sqlite), /중복/);
  assert.throws(() => encode("sql", ["x"], [[pg("text", "x")]], { ...postgres, schema: "a\0b" }), /NUL/);
  assert.throws(() => encode("sql", ["x"], [[pg("text", "x")]], { ...postgres, table: "한".repeat(22) }), /63바이트/);
});

test("StackPort import limits count actual UTF-8 bytes", () => {
  const row = [cell("text", "a")];
  assert.throws(() => encode("json", ["v"], Array(1001).fill(row), sqlite), /1,000행/);
  assert.throws(() => encode("json", Array(65).fill("v"), [Array(65).fill(row[0])], sqlite), /64열/);
  assert.throws(() => encode("json", ["v"], Array(400).fill([cell("text", "가".repeat(4096))]), sqlite), /4 MiB/);
});
