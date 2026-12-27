import { strict as assert } from "node:assert";
import { registerHooks } from "node:module";
import { test } from "node:test";

const hooks = registerHooks({ resolve(name, context, next) {
  return next(["./biAggregate", "./gridStatistics", "./cellCalendar", "./biFields"].includes(name) ? name + ".ts" : name, context);
} });
const { calculateFields } = await import("../src/biCalculate.ts");
const { aggregate } = await import("../src/biAggregate.ts");
hooks.deregister();

const n = value => ({ kind: "number", value: String(value) });
const rounded = value => ({ ...n(value), rounded: true });
const t = value => ({ kind: "text", value });
const sqlNull = { kind: "null" };
const missing = { kind: "unavailable" };
const math = (op, column = 0, operand = { column: 1 }) => ({ name: op, kind: "math", op, column, operand });
const windowField = (rollup, column = 1, partition = 0) => ({ name: rollup, kind: "window", rollup, column, partition });
const dateField = part => ({ name: part, kind: "date", part, column: 0 });
const convert = (format, column = 0) => ({ name: format, kind: "convert", format, column });
const clean = { missing: 0, rounded: 0, nulls: 0 };
const dataset = rows => ({ columns: ["a", "b"], rows });
const computed = reply => reply.data.rows.map(row => row.slice(2));

test("calculations preserve source metadata and input cells and bind earlier calculated columns on each refresh", () => {
  const source = { ...dataset([[t("9007199254740993"), n(".2")], [t("1.00"), n("1e-2")]]),
    captured: 153, rowNumbers: [12, 14], missing: 0, omitted: 1 };
  const before = structuredClone(source);
  const fields = [convert("number"), math("multiply", 2), math("add", 3, { literal: "0.10" }), convert("text", 4)];
  const reply = calculateFields(source, fields);
  assert.deepEqual(source, before);
  assert.deepEqual(reply.data.columns, ["a", "b", "number", "multiply", "add", "text"]);
  assert.equal(reply.data.captured, 153);
  assert.deepEqual(reply.data.rowNumbers, [12, 14]);
  assert.equal(reply.data.omitted, 1);
  assert.deepEqual(reply.stats, fields.map(() => clean));
  assert.deepEqual(computed(reply), [
    [n("9007199254740993"), n("1801439850948198.6"), n("1801439850948198.7"), t("1801439850948198.7")],
    [n(1), n("0.01"), n("0.11"), t("0.11")],
  ]);
  assert.equal(aggregate(reply.data, { measure: 4, dimension: null, rollup: "sum", sort: "source", limit: 8 }).total,
    "1801439850948198.81");
  const next = calculateFields(dataset([[t("10"), n("2.0")]]), fields);
  assert.deepEqual(computed(next)[0], [n(10), n(20), n("20.1"), t("20.1")]);
  assert.deepEqual(calculateFields(source, []), { data: source, stats: [] });
});

test("numeric operands never coerce text, SQL NULL stays distinct from malformed or hidden values", () => {
  const source = dataset([[n("1e3"), n("-0.1000")], [n(2), t("2")], [sqlNull, n(3)], [n(4), sqlNull],
    [n("1e9999"), n(2)], [n(1), missing], [n(2)], [n(4), { kind: "binary", value: "1" }]]);
  const answer = calculateFields(source, [math("subtract")]);
  assert.deepEqual(answer.stats, [{ ...clean, nulls: 2, missing: 5 }]);
  assert.deepEqual(answer.data.rows.map(row => row[2]), [n("1000.1"), missing, sqlNull, sqlNull,
    missing, missing, missing, missing]);
  const invalid = dataset([[t("5,500"), n(0)], [t(""), n(0)], [{ kind: "binary", value: "secret" }, n(1)]]);
  assert.deepEqual(computed(calculateFields(invalid, [convert("number"), convert("text")])),
    [[missing, t("5,500")], [missing, t("")], [missing, missing]]);
});

test("division and averages round at twelve places with signed ties away from zero and count affected cells", () => {
  const samples = dataset([[n("9007199254740993"), n("2")], [n(1), n("3")], [n("-1"), n("-6")],
    [n("1e-12"), n("-2")], [n("1e-12"), n("2")], [n("1e-15"), n("3.0")], [n(1), n("-0.0")]]);
  const answer = calculateFields(samples, [math("divide")]);
  assert.deepEqual(answer.data.rows.map(row => row[2]), [n("4503599627370496.5"), rounded("0.333333333333"),
    rounded("0.166666666667"), rounded("-0.000000000001"), rounded("0.000000000001"), rounded(0), missing]);
  assert.deepEqual(answer.stats, [{ ...clean, rounded: 5, missing: 1 }]);
  const averages = calculateFields(dataset([[t("x"), n(0)], [t("x"), n("-0.000000000001")],
    [t("x"), sqlNull], [t("y"), n(25)]]), [windowField("mean")]);
  assert.deepEqual(averages.data.rows.map(row => row[2]), [rounded("-0.000000000001"), rounded("-0.000000000001"),
    rounded("-0.000000000001"), n(25)]);
  assert.deepEqual(averages.stats, [{ ...clean, rounded: 3 }]);
});

test("inherited rounding survives either operand and conversions without adding new rounding events", () => {
  const result = calculateFields(dataset([[n(1), n(3)], [n(6), n(3)]]), [
    math("divide"), math("multiply", 2, { literal: "3" }), math("subtract", 0, { column: 3 }),
    convert("text", 4), convert("number", 5), math("divide", 6, { literal: "1" }), math("divide", 2, { column: 4 }),
  ]);
  assert.deepEqual(computed(result), [
    [rounded("0.333333333333"), rounded("0.999999999999"), rounded("0.000000000001"),
      { ...t("0.000000000001"), rounded: true }, rounded("0.000000000001"), rounded("0.000000000001"), rounded("333333333333")],
    [n(2), n(6), n(0), t("0"), n(0), n(0), missing],
  ]);
  assert.deepEqual(result.stats, [{ ...clean, rounded: 1 }, clean, clean, clean, clean, clean, { ...clean, missing: 1 }]);
  const invalid = calculateFields(dataset([[rounded(1), n(0)], [rounded(2), sqlNull]]), [math("divide")]);
  assert.deepEqual(computed(invalid), [[missing], [sqlNull]]);
});

test("windows and chart totals keep rounding only for contributing values, independently per group", () => {
  const source = dataset([[t("a"), rounded("1.5")], [t("a"), n("2")],
    [t("b"), n("-2")], [t("b"), rounded("3")], [t("c"), n("1")], [t("c"), n("2")]]);
  const rollups = ["sum", "mean", "min", "max", "count", "distinct"];
  const result = calculateFields(source, rollups.map(op => windowField(op)));
  const first = [rounded("3.5"), rounded("1.75"), rounded("1.5"), n(2), n(2), n(2)];
  const second = [rounded(1), rounded("0.5"), n(-2), rounded(3), n(2), n(2)];
  const third = [n(3), n("1.5"), n(1), n(2), n(2), n(2)];
  assert.deepEqual(computed(result), [first, first, second, second, third, third]);
  assert.deepEqual(result.stats, Array(6).fill(clean));
  const config = { dimension: 0, measure: 1, sort: "source", limit: 8 };
  for (const [i, rollup] of rollups.entries()) {
    const summary = aggregate(source, { ...config, rollup });
    assert.deepEqual(summary.groups.map(group => group.approximate), [!!first[i].rounded, !!second[i].rounded, false]);
    assert.equal(summary.approximate, ["sum", "mean", "max"].includes(rollup));
  }
  assert.equal(aggregate(source, { ...config, rollup: "sum" }, [1, 2, 4, 5]).approximate, false);
});

test("equal extrema are marked approximate in either row order if one of the tied values was rounded", () => {
  const rows = [[t("a"), rounded("1.0")], [t("a"), n("1")]];
  for (const source of [dataset(rows), dataset([...rows].reverse())]) {
    for (const rollup of ["min", "max"]) {
      const result = calculateFields(source, [windowField(rollup)]);
      assert.deepEqual(computed(result), [[rounded(1)], [rounded(1)]]);
      const summary = aggregate(source, { dimension: 0, measure: 1, sort: "source", limit: 3, rollup });
      assert.equal(summary.groups[0].approximate, true);
      assert.equal(summary.approximate, true);
    }
  }
});

test("every numeric condition compares exact decimals and preserves its selected output as text", () => {
  const data = dataset([[n("9007199254740993"), n("9007199254740992")], [n("5.0"), n("0.5e1")],
    [n("-.0001"), n("0")], [sqlNull, n(2)], [t("1"), n(3)]]);
  const fields = ["eq", "ne", "lt", "lte", "gt", "gte"].map(op =>
    ({ kind: "condition", column: 0, name: op, op, operand: { column: 1 }, yes: "1", no: "0" }));
  const result = calculateFields(data, fields);
  assert.deepEqual(computed(result), ["010011", "100101", "011100"].map(string => [...string].map(t))
    .concat([Array(6).fill(sqlNull), Array(6).fill(missing)]));
  const literal = calculateFields(data, [{ ...fields[3], operand: { literal: "5" }, yes: "이하", no: "초과" }]);
  assert.deepEqual(literal.data.rows.map(row => row[2]), [t("초과"), t("이하"), t("이하"), sqlNull, missing]);
});

test("Gregorian periods use the database calendar date without converting an offset to the local zone", () => {
  const parts = ["year", "quarter", "month", "day", "weekday"].map(dateField);
  const source = dataset(["2024-02-29T00:01:02.000000001+14:00", "1999-12-31 23:59:59-10", "0001-04-01",
    "2000-07-01T01:23Z", "1900-02-29", "2024-02-30", "2024-01-01T24:00Z", "2024-01-01 10:01+25:00",
    "0000-01-01", "01:00", "2025-03-03T10:22:60", "2025-03-03 junk", ""].map(value => [t(value), n(0)]));
  source.rows.push([sqlNull, n(0)]);
  const result = calculateFields(source, parts);
  assert.deepEqual(computed(result).slice(0, 4), [
    ["2024", "2024-Q1", "2024-02", "2024-02-29", "목요일"],
    ["1999", "1999-Q4", "1999-12", "1999-12-31", "금요일"],
    ["0001", "0001-Q2", "0001-04", "0001-04-01", "일요일"],
    ["2000", "2000-Q3", "2000-07", "2000-07-01", "토요일"],
  ].map(row => row.map(t)));
  assert.deepEqual(result.stats, parts.map(() => ({ ...clean, nulls: 1, missing: 9 })));
});

test("window partitions use typed keys, skip SQL NULL, and match earlier calculated fields by row", () => {
  const source = dataset([[n(1), n("1.1")], [t("1"), n("-3")], [n("1.0"), n("2.2")],
    [n("1e0"), sqlNull], [t("1"), n("-3.00")], [sqlNull, sqlNull], [missing, n(4)]]);
  const windows = ["sum", "mean", "min", "max", "count", "distinct"].map(op => windowField(op));
  const result = calculateFields(source, windows);
  const first = ["3.3", "1.65", "1.1", "2.2", 2, 2].map(n);
  const second = [-6, -3, -3, -3, 2, 1].map(n);
  assert.deepEqual(computed(result), [first, second, first, first, second, [sqlNull, sqlNull, sqlNull, sqlNull, n(0), n(0)],
    Array(6).fill(missing)]);
  const repeated = calculateFields(source, [math("multiply", 1, { literal: "10" }), windowField("sum", 2, null)]);
  assert.deepEqual(repeated.data.rows.map(row => row[3]), Array(source.rows.length).fill(n(13)));
});

test("an incomplete numeric partition does not silently become a partial aggregate", () => {
  const input = dataset([[t("a"), n(7)], [t("a"), missing], [t("b"), t("7")], [t("b"), n(7)], [t("c"), n(7)]]);
  const output = calculateFields(input, [windowField("sum"), windowField("distinct"), windowField("count")]);
  assert.deepEqual(computed(output), [[missing, missing, missing], [missing, missing, missing], [missing, n(2), n(2)],
    [missing, n(2), n(2)], [n(7), n(1), n(1)]]);
});

test("row, field, string and decimal limits also apply to chained calculations", () => {
  const huge = "9".repeat(1024);
  const source = dataset([[n(huge), n(1)], [n("1e1024"), n("1e1024")], [t("a".repeat(1025)), n(0)]]);
  const { data } = calculateFields(source, [math("add"), math("multiply"), math("subtract", 2), convert("text")]);
  assert.deepEqual(data.rows[0].slice(2), [missing, n(huge), missing, t(huge)]);
  assert.deepEqual(data.rows[1].slice(2), [missing, missing, missing, t("1e1024")]);
  assert.deepEqual(data.rows[2].slice(2), [missing, missing, missing, missing]);
  assert.throws(() => calculateFields(source, Array(13).fill(math("add"))), RangeError);
  assert.throws(() => calculateFields(dataset(Array(10_001).fill([])), [math("add")]), RangeError);
});
