import { strict as assert } from "node:assert";
import { test } from "node:test";
import { databaseStatCell as adapt } from "../src/databaseStatCell.ts";
import { pageStatistics } from "../src/gridStatistics.ts";

const preview = (text, encoding = "utf8") => ({ text, encoding, bytes: text.length, truncated: false });
const pg = value => ({ value, truncated: false });

test("catalog and wire numeric types retain all decimal digits and exponents", () => {
  const value = "9007199254740993.00000001";
  const types = {
    postgres: ["bigint", "int8", "double precision", "numeric(40,8)"],
    mysql: ["int", "LONG", "LONGLONG", "NEWDECIMAL", "int24"],
    sql_server: ["Int4", "Intn", "Decimaln", "money", "Numericn", "decimal(34,8)"],
    oracle: ["NUMBER(*,8)", "NUMBER(16,-2)", "BINARY_DOUBLE", "FLOAT(126)"],
    snowflake: ["FIXED", "NUMBER(34,8)", "REAL"],
  };
  for (const [engine, aliases] of Object.entries(types)) {
    for (const alias of aliases) {
      assert.deepEqual(adapt(engine, alias, engine === "postgres" ? pg(value) : preview(value)), { kind: "number", value }, alias);
    }
  }
  const stats = pageStatistics([adapt("postgres", "numeric", pg(value)), adapt("oracle", "NUMBER", preview("-.1E-7"))]);
  assert.equal(stats.sum, "9007199254740993");
  assert.equal(stats.numeric, 2);
});

test("no implicit conversion of numeric-looking text, non-finite numbers, temporal or array types", () => {
  const stats = pageStatistics([
    adapt("oracle", "LONG", preview("001")),
    adapt("mysql", "BLOB", preview("01")),
    adapt("mysql", "VAR_STRING", preview("1")),
    adapt("postgres", "numeric(10,2)[]", pg("{1,2}")),
    adapt("postgres", "date", pg("2026-03-15")),
    adapt("snowflake", "BOOLEAN", preview("1")),
    adapt("sql_server", "Bit", preview("0")),
    adapt("postgres", "float8", pg("NaN")),
    adapt("oracle", "BINARY_DOUBLE", preview("-Infinity")),
  ]);
  assert.equal(stats.numeric, 0);
  assert.equal(stats.distinct, 9);
  assert.equal(stats.excluded, 0);
  assert.deepEqual(stats.types, [{ label: "기타", count: 6 }, { label: "텍스트", count: 3 }]);
});

test("SQL NULL, empty text, actual marker strings and missing previews are distinct", () => {
  const marker = "[미리보기 미지원]";
  const stats = pageStatistics([
    adapt("postgres", "int4", pg(null)),
    adapt("sql_server", "Int1", null),
    adapt("mysql", "text", preview("")),
    adapt("postgres", "text", pg("NULL")),
    adapt("sql_server", "nvarchar(max)", preview(marker)),
    adapt("oracle", "LONG", preview(marker)),
    adapt("oracle", "LONG", { ...preview(marker), bytes: null }),
    adapt("oracle", "BFILE", preview("[BFILE 미리보기 미지원]")),
    adapt("sql_server", "UDT", preview(marker)),
    adapt("postgres", "int8", { ...pg("999"), truncated: true }),
    adapt("snowflake", "FIXED", { ...preview("123"), truncated: true }),
    adapt("oracle", "NUMBER", preview("1,222")),
  ]);
  assert.equal(stats.nulls, 2);
  assert.equal(stats.empty, 1);
  assert.equal(stats.distinct, 3);
  assert.equal(stats.excluded, 6);
  assert.equal(stats.numeric, 0);
});

test("binary previews accept only complete bytes and never contribute to numeric sums", () => {
  const stats = pageStatistics([
    adapt("postgres", "bytea", pg("\\xAb00")),
    adapt("postgres", "custom", { ...pg("ab00"), hex: true }),
    adapt("mysql", "BLOB", preview("AB00", "hex")),
    adapt("sql_server", "BigVarBin", preview("10", "hex")),
    adapt("postgres", "bytea", pg("\\033")),
    adapt("snowflake", "BINARY", preview("A", "hex")),
    adapt("oracle", "RAW", { ...preview("AB00", "hex"), truncated: true }),
  ]);
  assert.equal(stats.distinct, 2);
  assert.equal(stats.excluded, 3);
  assert.equal(stats.repeated, 2);
  assert.equal(stats.numeric, 0);
});
