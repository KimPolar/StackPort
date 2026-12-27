import { strict as assert } from "node:assert";
import { registerHooks } from "node:module";
import { test } from "node:test";

const hooks = registerHooks({ resolve(name, context, next) {
  return next(/^\.\/(bi\w+|gridStatistics)$/.test(name) ? name + ".ts" : name, context);
} });
const { analyze, chartFilter } = await import("../src/biAnalysis.ts");
const { filterIndices, filterKey } = await import("../src/biData.ts");
const { removeField } = await import("../src/biFields.ts");
hooks.deregister();

const n = value => ({ kind: "number", value: String(value) });
const t = value => ({ kind: "text", value });
const data = rows => ({ columns: ["longitude", "latitude", "amount"], rows });
const dataset = rows => data(rows.map(row => row.map(n)));
const all = source => source.rows.map((_, i) => i);
const scatter = { kind: "scatter", dimension: 0, axis: 1, measure: null, rollup: "count", sort: "source", limit: 12 };

test("duplicate points use exact weights and selecting two pairs never includes their cross product", () => {
  const input = dataset([[1, 2, "0.1"], [3, 4, 9], ["1.0", 2, "0.2"], [1, 4, 1], [3, 2, 2]]);
  const chart = { ...scatter, kind: "bubble", measure: 2, rollup: "sum" };
  const result = analyze(input, chart, all(input));
  assert.equal(result.total, "12.3");
  assert.equal(result.groups[0].value, "0.3");
  assert.deepEqual(result.groups[0].rows, [0, 2]);
  assert.equal(analyze(input, scatter, all(input)).groups[0].value, "2");
  const selection = chartFilter(chart, result.groups.slice(0, 2));
  assert.deepEqual(filterIndices(input, [selection]), [0, 1, 2]);
  assert.deepEqual(filterIndices(data([...input.rows].reverse()), [selection]), [2, 3, 4]);
  assert.deepEqual(filterIndices(input, [selection, { column: 1, values: [{ key: "number:2" }] }]), [0, 2]);
  assert.equal(chartFilter(chart, []), null);
});

test("filters sharing one axis have independent identities, including comma-separated text labels", () => {
  const input = data([[t("a, b"), t("c"), t("z")], [t("a"), t("b, c"), t("z")],
    [t("a, b"), t("d"), t("z")], [t("a, b"), t("c"), t("w")]]);
  const chart = { ...scatter, kind: "heatmap" };
  const other = { ...chart, axis: 2 };
  const { groups } = analyze(input, chart, all(input));
  assert.equal(groups[0].label, '("a, b", c)');
  assert.equal(groups[1].label, '(a, "b, c")');
  const xy = chartFilter(chart, [groups[0]]);
  const xz = chartFilter(other, analyze(input, other, all(input)).groups.slice(0, 1));
  assert.equal(new Set([xy, xz, { column: 0 }].map(filterKey)).size, 3);
  assert.deepEqual(filterIndices(input, [xy, xz]), [0]);
});

test("deleting an unused earlier calculation keeps pair and bin predicates bound to the same values", () => {
  const before = dataset([[1, 42, 1, 2, 0], [2, 42, 1, 4, 1], [3, 42, 1, 2, 2], [4, 42, 3, 2, 3]]);
  before.columns = ["raw", "remove", "x", "y", "value"];
  const source = { name: "remove", kind: "convert", format: "number", column: 0 };
  const fields = [source, { ...source, name: "x" }, { ...source, name: "y" },
    { kind: "math", column: 2, name: "value", op: "multiply", operand: { column: 3 } }];
  const coords = { ...scatter, dimension: 2, axis: 3 };
  const hist = { kind: "histogram", measure: 4, dimension: null, rollup: "count", limit: 3, sort: "source" };
  const filters = [coords, hist].map(chart => chartFilter(chart, analyze(before, chart, all(before)).groups.slice(0, 1)));
  const bindings = { fields, filters, charts: [coords, hist], pendingColumns: [4, 0] };
  const result = removeField(0, 1, bindings);
  assert.deepEqual(result.pendingColumns, [3, 0]);
  assert.equal(result.fields[2].column, 1);
  assert.deepEqual(result.fields[2].operand, { column: 2 });
  assert.deepEqual(result.charts, [{ ...scatter, dimension: 1, axis: 2 }, { ...hist, measure: 3 }]);
  const next = data(before.rows.map(([raw, , x, y, amount]) => [raw, x, y, amount]));
  assert.deepEqual(filterIndices(next, result.filters), [0]);
  assert.deepEqual(filterIndices(next, result.filters.slice(0, 1)), [0, 2]);
  assert.deepEqual(filterIndices(before, filters), [0]);
  assert.throws(() => removeField(1, 1, bindings), /계산/);
  assert.throws(() => removeField(3, 1, bindings), /차트/);
  assert.throws(() => removeField(3, 1, { ...bindings, charts: [], pendingColumns: [] }), /필터/);
});

test("map bounds are inclusive on both axes without rounding out-of-range decimals", () => {
  const input = dataset([[180, -90], [-180, 90], [0, 0], [0, "-90.0000000000000001"], ["180.0000000000000001", 0]]);
  input.rows.push([t("0"), n(1)], [n(1), { kind: "null" }], [{ kind: "unavailable" }, n(0)], [n(0)]);
  const result = analyze(input, { ...scatter, kind: "map" }, all(input));
  assert.deepEqual(result.groups.map(point => point.rows), [[0], [1], [2]]);
  assert.equal(result.skipped, 6);
  assert.equal(analyze(input, scatter, all(input)).used, 5);
});

test("heatmap preserves SQL types and admits every observed intersection on the visible grid", () => {
  const input = data([[n(1), t("")], [t("1"), t("")], [{ kind: "null" }, t("NULL")],
    [t("NULL"), t("")], [n(1), t("NULL")], [t("1"), t("NULL")]]);
  const chart = { ...scatter, kind: "heatmap", limit: 3 };
  const result = analyze(input, chart, all(input));
  assert.equal(result.totalGroups, 6);
  assert.deepEqual(result.groups.map(item => item.rows[0]), [0, 1, 2, 4, 5]);
  assert.deepEqual(filterIndices(input, [chartFilter(chart, [result.groups[1]])]), [1]);
  const grid = dataset(Array.from({ length: 169 }, (_, i) => [i % 13, Math.floor(i / 13)]));
  const full = analyze(grid, { ...chart, limit: 12 }, all(grid));
  assert.equal(full.groups.length, 144);
  assert.equal(full.totalGroups, 169);
  assert.equal(full.total, "169");
});

test("coordinate display caps never change the total or discard a later matching row", () => {
  const input = dataset(Array.from({ length: 501 }, (_, i) => [i, i * 2]));
  input.rows.push([n(0), n(0)]);
  const result = analyze(input, scatter, all(input));
  assert.equal(result.groups.length, 500);
  assert.equal(result.totalGroups, 501);
  assert.equal(result.total, "502");
  assert.deepEqual(result.groups[0].rows, [0, 501]);
});

test("histogram selections keep the original intervals when a refresh changes both extrema", () => {
  const input = dataset([[0], [1], [2], [3]]);
  const chart = { kind: "histogram", measure: 0, dimension: null, rollup: "count", limit: 3, sort: "source" };
  const { groups } = analyze(input, chart, all(input));
  assert.deepEqual(groups.map(item => item.rows), [[0], [1], [2, 3]]);
  const filter = chartFilter(chart, [groups[0], groups[2]]);
  const next = dataset([[-1], [0], ["0.9999999999999999999"], [1], [2], [3], [4]]);
  next.rows.push([t("2")], [{ kind: "unavailable" }]);
  assert.deepEqual(filterIndices(next, [filter]), [1, 2, 4, 5]);
});
