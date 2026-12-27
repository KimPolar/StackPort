import { strict as assert } from "node:assert";
import { registerHooks } from "node:module";
import { test } from "node:test";

const hooks = registerHooks({ resolve(name, context, next) {
  return next(/^\.\/(bi\w+|gridStatistics|cellCalendar)$/.test(name) ? name + ".ts" : name, context);
} });
const { rangeDomain, rangeFilter, rangePosition } = await import("../src/biRange.ts");
const { filterIndices } = await import("../src/biData.ts");
const { removeField } = await import("../src/biFields.ts");
hooks.deregister();

const n = value => ({ kind: "number", value: String(value) });
const t = value => ({ kind: "text", value });
const nil = { kind: "null" };
const single = cells => ({ columns: ["value"], rows: cells.map(cell => [cell]) });

test("numeric range stops use exact decimals and count repeated valid cells without coercion", () => {
  const values = ["-100", "-10.1", "-10", "-9.1", "-0.11", "-0.1", "0", "0.01", "1", "1.01", "1.1", "10",
    "9007199254740992", "9007199254740993", "9007199254740993.0000000000000001"];
  const data = single([...values.map(n).reverse(), n("-0.0"), n("+001.0"), n("1e-2"),
    t("1"), nil, n("NaN"), n("1e9999"), { kind: "number" }, { kind: "unavailable", value: "2" }, { kind: "binary", value: "3" }]);
  assert.deepEqual(rangeDomain(data, 0, "number"), { values, valid: values.length + 3 });
  const filter = rangeFilter(0, "number", "9007199254740993.0", "+9007199254740993");
  assert.deepEqual(filterIndices(data, [filter]), [1]);
  assert.deepEqual(filterIndices(data, [rangeFilter(0, "number", "-1.0e1", "1e-2")]), [7, 8, 9, 10, 11, 12, 15, 17]);
  assert.deepEqual(rangeDomain(data, 1, "number"), { values: [], valid: 0 });
});

test("calendar intervals include the original whole day across timezone offsets and leap days", () => {
  const data = single([t("2024-03-01T00:15:00+14:00"), t("2024-02-29T00:00:00+09:00"),
    t("2024-02-29 23:59:59.123456789-11"), { kind: "other", value: "2024-02-28" },
    t("2024-02-29"), t("2023-02-29"), t("2024-02-29T24:00Z"), t("11:11"), t(""), nil,
    n("2024-02-29"), { kind: "unavailable", value: "2024-02-29" }, { kind: "binary", value: "2024-02-29" }]);
  assert.deepEqual(rangeDomain(data, 0, "date"), { values: ["2024-02-28", "2024-02-29", "2024-03-01"], valid: 5 });
  const day = rangeFilter(0, "date", "2024-02-29", "2024-02-29");
  assert.deepEqual(filterIndices(data, [day]), [1, 2, 4]);
  const from = rangeFilter(0, "date", "2024-02-29", "");
  const through = rangeFilter(0, "date", "", "2024-02-29");
  assert.equal(from.values[0].label, "2024-02-29부터");
  assert.equal(through.values[0].label, "2024-02-29까지");
  assert.deepEqual(filterIndices(data, [from]), [0, 1, 2, 4]);
  assert.deepEqual(filterIndices(data, [through]), [1, 2, 3, 4]);
});

test("open intervals and non-observed boundaries are retained across refresh and combined with other filters", () => {
  const number = rangeFilter(0, "number", " 3.0 ", " +1e1");
  const date = rangeFilter(1, "date", "2025-01-01", "2025-01-31");
  const server = { column: 2, values: [{ key: "text:서울", label: "서울" }] };
  const filters = [date, number, server];
  const page = { columns: ["금액", "날짜", "서버"], rows: [[n(5), t("2025-01-05"), t("서울")]] };
  assert.deepEqual(filterIndices(page, filters), [0]);
  const refreshed = { ...page, rows: [
    [n(2), t("2025-01-05"), t("서울")], [n(3), t("2025-01-01"), t("서울")], [n("4.999"), t("2025-01-10"), t("서울")],
    [n(8), t("2025-01-01"), t("부산")], [n(9), t("2024-12-31"), t("서울")], [n(10), t("2025-01-31"), t("서울")],
    [n("10.0000000000000000001"), t("2025-01-20"), t("서울")], [nil, t("2025-01-20"), t("서울")],
  ] };
  assert.deepEqual(filterIndices(refreshed, filters), [1, 2, 5]);
  assert.deepEqual(number.range, { kind: "number", lower: "3", upper: "10" });
  assert.equal(number.values[0].label, "3 ~ 10");
  assert.equal(rangeFilter(0, "number", "3", "").values[0].label, "3 이상");
  assert.equal(rangeFilter(0, "number", "", "10").values[0].label, "10 이하");
  assert.deepEqual(filterIndices(refreshed, [rangeFilter(0, "number", "10", "")]), [5, 6]);
  assert.deepEqual(filterIndices(refreshed, [rangeFilter(0, "number", "", "3")]), [0, 1]);
});

test("range predicates follow their recalculated column when an earlier field is removed", () => {
  const fields = ["discard", "amount"].map(name => ({ name, kind: "convert", column: 0, format: "number" }));
  const range = rangeFilter(2, "number", "-1", "1");
  const bindings = { fields, filters: [range], pendingColumns: [], charts: [] };
  const { filters } = removeField(0, 1, bindings);
  assert.equal(filters[0].column, 1);
  assert.equal(range.column, 2);
  assert.deepEqual(filterIndices({ columns: ["raw", "amount"], rows: [[t("1"), n(1)], [t("2"), n(2)]] }, filters), [0]);
  assert.throws(() => removeField(1, 1, bindings), /필터/);
});

test("empty, reversed and invalid bounds produce actionable errors without silently changing the interval", () => {
  assert.throws(() => rangeFilter(0, "number", " ", ""), /입력/);
  assert.throws(() => rangeFilter(0, "number", "-1.1", "-1.10000000000001"), /최솟값/);
  assert.throws(() => rangeFilter(0, "date", "2025-02-01", "2025-01-31"), /시작일/);
  for (const value of ["2024-01-01T10:00Z", "2023-02-29", "2025-04-31", "0000-01-01", "12:33:00"]) {
    assert.throws(() => rangeFilter(0, "date", value, ""), /날짜/);
  }
  for (const value of ["1,500", "5원", "--2", "1e9999", "9".repeat(2049), "NaN", "Infinity"]) {
    assert.throws(() => rangeFilter(0, "number", "1", value), /숫자/);
  }
});

test("slider ends snap inward, keep adjacent big integers distinct and clamp inactive positions", () => {
  const values = ["-20", "-1", "0", "9007199254740992", "9007199254740993"];
  const stops = (input, domain = values, kind = "number") =>
    ["lower", "upper"].map(side => rangePosition(domain, kind, input, side));
  assert.deepEqual(stops("-1"), [1, 1]);
  assert.deepEqual(stops("-2"), [1, 0]);
  assert.deepEqual(stops("9007199254740992.7"), [4, 3]);
  assert.deepEqual(stops("9007199254740993"), [4, 4]);
  assert.deepEqual(stops("-21"), [0, 0]);
  assert.deepEqual(stops("1e25"), [4, 4]);
  assert.deepEqual(stops(""), [0, 4]);
  assert.deepEqual(stops("-"), [0, 4]);
  assert.deepEqual(stops("100", []), [0, 0]);
  assert.deepEqual(stops("2024-02-29", ["2024-02-28", "2024-03-01"], "date"), [1, 0]);
  const data = single([n("1e1024"), n("1e-1024")]);
  const domain = rangeDomain(data, 0, "number").values;
  assert.deepEqual(stops(domain[1], domain), [1, 1]);
  assert.deepEqual(filterIndices(data, [rangeFilter(0, "number", domain[0], domain[0])]), [1]);
});

test("the domain covers all 10,000 source rows including values beyond the option search cap", () => {
  const source = single(Array.from({ length: 10000 }, (_, i) => n(9999 - i)));
  const { values, valid } = rangeDomain(source, 0, "number");
  assert.equal(valid, 10000);
  assert.equal(values.length, 10000);
  assert.equal(rangePosition(values, "number", "9997.5", "lower"), 9998);
  assert.deepEqual(filterIndices(source, [rangeFilter(0, "number", "9997.5", "")]), [0, 1]);
});
