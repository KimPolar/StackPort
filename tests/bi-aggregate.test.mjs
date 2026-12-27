import { strict as assert } from "node:assert";
import { registerHooks } from "node:module";
import { test } from "node:test";

const hooks = registerHooks({ resolve(specifier, context, next) {
  return next(specifier === "./gridStatistics" && context.parentURL?.endsWith("/src/biAggregate.ts")
    ? specifier + ".ts" : specifier, context);
} });
const { aggregate, category } = await import("../src/biAggregate.ts");
hooks.deregister();

const text = value => ({ kind: "text", value });
const num = value => ({ kind: "number", value });
const nil = { kind: "null" };
const masked = { kind: "unavailable", value: "private" };
const blob = { kind: "binary", value: "deadbeef" };
const config = { dimension: 0, measure: 1, rollup: "sum", sort: "source", limit: 15 };
function group(rows, settings, indices) {
  return aggregate({ columns: ["key", "amount"], rows }, { ...config, ...settings }, indices);
}

test("categories identify typed values, aliases, SQL NULL and empty text without exposing unavailable data", () => {
  const cells = [num("0"), text("0"), nil, text("NULL"), text(""), text("(빈 문자열)"), text(" "),
    text('"0"'), text("같음"), { kind: "other", value: "같음" }, text("같음 · 기타")];
  const categories = cells.map(category);
  assert.equal(new Set(categories.map(item => item.key)).size, cells.length);
  assert.equal(new Set(categories.map(item => item.label)).size, cells.length);
  assert.deepEqual(category(num("-.0e4")), category(num("0")));
  assert.deepEqual(category(num("+0123.400e-1")), category(num("12.34")));
  assert.notEqual(category(num("9007199254740992")).key, category(num("9007199254740993")).key);
  for (const cell of [blob, masked, undefined, text(undefined), num("NaN"), num("0x20"), num("1e9999"), num(1)]) {
    assert.equal(category(cell), null);
  }
});

test("exact sums and extrema retain input precision and sort independently of source order", () => {
  const a = text("동부"), b = text("서부"), c = text("중부");
  const rows = [[a, num("9007199254740993")], [b, num("9007199254740993")], [a, num(".00005")],
    [c, num("-0.0000123")], [c, num("-12.34e2")], [c, num("1234")]];
  const report = group(rows, { sort: "desc", limit: 2 });
  assert.equal(report.total, "18014398509481986.0000377");
  assert.equal(report.approximate, false);
  assert.equal(report.used, rows.length);
  assert.equal(report.totalGroups, 3);
  assert.deepEqual(report.groups.map(point => [point.value, point.rows]), [
    ["9007199254740993.00005", [0, 2]], ["9007199254740993", [1]],
  ]);
  assert.equal(group(rows, { sort: "asc", limit: 1 }).groups[0].value, "-0.0000123");
  assert.equal(group(rows, { rollup: "min" }).total, "-1234");
  assert.equal(group(rows, { rollup: "max" }).total, "9007199254740993");
  assert.equal(group(rows, { rollup: "min" }).groups[1].value, "9007199254740993");
  assert.equal(group(rows, { rollup: "max", dimension: null }, [3, 4]).total, "-0.0000123");
});

test("means use all contributing rows for the total and sort by exact values before rounding", () => {
  const rows = [[text("A"), num("1")], [text("B"), num(".333333331")],
    [text("A"), num("0")], [text("A"), num("0")]];
  const report = group(rows, { rollup: "mean", sort: "asc" });
  assert.deepEqual(report.groups.map(point => [point.label, point.value, point.approximate]), [
    ["B", "0.333333331", false], ["A", "0.33333333", true],
  ]);
  assert.equal(report.total, "0.33333333275");
  assert.equal(report.approximate, false);
  const ties = Array.from({ length: 512 }, (_, i) => [text("A"), num(i === 0 ? "-1" : "0")]);
  const rounded = group(ties, { rollup: "mean" });
  assert.equal(rounded.total, "-0.00195313");
  assert.equal(rounded.approximate, true);
});

test("row counts keep NULL measures and category types, distinct totals deduplicate across groups", () => {
  const a = text("A"), b = text("B");
  const rows = [[a, num("1")], [a, num("10e-1")], [b, text("1")], [b, num("1")],
    [b, nil], [a, masked], [b, blob], [a, text("")], [a, text("")], [nil, num("1")]];
  const counts = group(rows, { rollup: "count", measure: null });
  assert.equal(counts.total, "10");
  assert.deepEqual(counts.groups.map(point => point.value), ["5", "4", "1"]);
  const report = group(rows, { rollup: "distinct" });
  assert.equal(report.total, "3");
  assert.equal(report.used, 7);
  assert.equal(report.skipped, 3);
  assert.deepEqual(report.groups.map(point => [point.value, point.rows]), [
    ["2", [0, 1, 7, 8]], ["2", [2, 3]], ["1", [9]],
  ]);
  assert.doesNotMatch(JSON.stringify(report), /private|deadbeef/);
});

test("only usable source cells contribute; no coercion from text, missing cells, invalid numbers or binary", () => {
  const rows = [[masked, num("12")], [blob, num("99")], [text("A"), text("5")],
    [text("A"), num("1e9999")], [text("A"), masked], [text("A"), nil], [text("A")], [nil, num("+3")]];
  const report = group(rows);
  assert.equal(report.total, "3");
  assert.equal(report.skipped, 7);
  assert.deepEqual(report.groups[0].rows, [7]);
  assert.doesNotMatch(JSON.stringify(report), /private|deadbeef/);
  assert.equal(group(rows, { dimension: null }).total, "114");
  for (const settings of [{ dimension: 10 }, { measure: null }, { measure: -1 }]) {
    assert.equal(group(rows, settings).total, null);
    assert.equal(group(rows, settings).skipped, rows.length);
  }
  for (const rollup of ["count", "distinct", "sum", "mean", "min", "max"]) {
    assert.deepEqual(group(rows, { rollup }, []), {
      groups: [], totalGroups: 0, skipped: 0, used: 0, approximate: false,
      total: ["count", "distinct"].includes(rollup) ? "0" : null,
    });
  }
});

test("filters retain source row numbers, stable ties and full totals beyond the displayed range", () => {
  const rows = ["z", "q", "k", "z", "a", "q"].map(name => [text(name), num("1")]);
  const indices = [5, 3, 0, 2, 1, 2, -1, 0.5, 100];
  const report = group(rows, { sort: "desc" }, indices);
  assert.deepEqual(report.groups.map(point => [point.label, point.rows]), [
    ["z", [0, 3]], ["q", [1, 5]], ["k", [2]],
  ]);
  assert.equal(report.used, 5);
  assert.equal(report.skipped, 0);
  assert.equal(report.total, "5");
  assert.deepEqual(group(rows, { sort: "label" }, indices).groups.map(point => point.label), ["k", "q", "z"]);
  const global = group(rows, { dimension: null, limit: 0 }, indices);
  assert.equal(global.total, "5");
  assert.equal(global.totalGroups, 1);
  assert.deepEqual(global.groups, []);
});

test("a full 10,000-row dataset is analyzed and larger snapshots are rejected without truncation", () => {
  const rows = Array.from({ length: 10_000 }, (_, i) => [num(String(i)), num("0.01")]);
  const result = group(rows, { sort: "desc", limit: 2 });
  assert.equal(result.total, "100");
  assert.equal(result.totalGroups, 10_000);
  assert.deepEqual(result.groups[1].rows, [1]);
  assert.throws(() => group([...rows, rows[0]]), RangeError);
});
