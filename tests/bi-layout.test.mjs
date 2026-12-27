import { strict as assert } from "node:assert";
import { test } from "node:test";
import { makeLayout, restoreLayout } from "../src/biLayout.ts";

const sales = {
  id: 82, title: "지역별 매출", kind: "donut", unit: "원", labels: false, color: "#157b69",
  dimension: 3, measure: 1, rollup: "sum", sort: "desc", limit: 8,
};
const count = {
  id: 7, title: "", kind: "kpi", unit: "", labels: true, color: "#486cc6",
  dimension: null, measure: null, rollup: "count", sort: "source", limit: 3,
};
const columns = ["ignored", "amount", "ignored", "region", "day"];

test("charts and shared filter columns survive reordered, hidden and additional fields", async () => {
  const charts = [sales, { ...count, dimension: 3 }];
  const layout = await makeLayout(columns, charts, [4, 3]);
  assert.equal(layout.columns.length, 3);
  assert.deepEqual(layout.charts.map(({ dimension, measure }) => [dimension, measure]), [[0, 1], [0, null]]);
  assert.deepEqual(layout.filter_columns, [2, 0]);
  const next = ["day", "region", "extra", "amount", "extra"];
  const restored = await restoreLayout(layout, next);
  assert.deepEqual(restored, { charts: [
    { ...sales, id: 1, dimension: 1, measure: 3 }, { ...count, id: 2, dimension: 1 },
  ], filterColumns: [0, 1] });
  assert.deepEqual(await makeLayout(next, restored.charts, restored.filterColumns), layout);
  assert.equal(charts[0].id, 82);
});

test("only explicit chart settings, referenced digests and filter positions are persisted", async () => {
  const names = ["'secret literal'", "secret_alias", "secret_filter", "secret_unused"];
  const unsafe = {
    ...sales, title: "", dimension: 0, measure: 1, sql: "SELECT secret", rows: ["secret row"],
    source: { profileId: "secret profile" }, filter: { value: "secret value" }, generatedTitle: "secret title",
    toJSON() { return "secret chart"; },
  };
  const layout = await makeLayout(names, [unsafe], [2]);
  assert.deepEqual(Object.keys(layout).sort(), ["charts", "columns", "filter_columns"]);
  assert.deepEqual(Object.keys(layout.charts[0]).sort(), Object.keys(sales).filter(key => key !== "id").sort());
  assert.equal(layout.columns.length, 3);
  for (const digest of layout.columns) assert.match(digest, /^[0-9a-f]{64}$/);
  assert.doesNotMatch(JSON.stringify(layout), /secret/i);
  layout.charts[0].rows = ["secret injected"];
  assert.deepEqual(await restoreLayout(layout, names), {
    charts: [{ ...sales, title: "", id: 1, dimension: 0 }], filterColumns: [2],
  });
});

test("a missing, masked, renamed or ambiguous referenced column fails without exposing names", async () => {
  const required = ["secret_name", "amount", "day"];
  const chart = { ...sales, dimension: 0 };
  const layout = await makeLayout(required, [chart], [2]);
  const missing = error => /필요한 열/.test(error.message) && !/secret_name|amount|day/.test(error.message);
  for (const name of required) {
    await assert.rejects(restoreLayout(layout, required.filter(item => item !== name)), missing);
    await assert.rejects(restoreLayout(layout, required.map(item => item === name ? item.toUpperCase() : item)), missing);
    const duplicate = [...required, name];
    const ambiguous = error => /같은 이름/.test(error.message) && !/secret_name|amount|day/.test(error.message);
    await assert.rejects(makeLayout(duplicate, [chart], [2]), ambiguous);
    await assert.rejects(restoreLayout(layout, duplicate), ambiguous);
  }
});

test("ungrouped row counts store one anchor, with explicit filters taking precedence", async () => {
  const layout = await makeLayout(["지역", "수량"], [count], []);
  assert.equal(layout.columns.length, 1);
  assert.deepEqual(await restoreLayout(layout, ["지역"]), { charts: [{ ...count, id: 1 }], filterColumns: [] });
  await assert.rejects(restoreLayout(layout, ["수량"]), /필요한 열/);
  const filtered = await makeLayout(["지역", "수량"], [count], [1]);
  assert.deepEqual(await restoreLayout(filtered, ["수량"]), { charts: [{ ...count, id: 1 }], filterColumns: [0] });
});

test("bounds and malformed settings are checked before a saved layout can be applied", async () => {
  const names = Array.from({ length: 128 }, (_, i) => String(i));
  const full = await makeLayout(names, Array(6).fill(count), names.map((_, i) => i));
  assert.equal(full.columns.length, 128);
  assert.equal((await restoreLayout(full, names)).charts.at(-1).id, 6);
  for (const invalid of [[], [...names, "extra"]]) {
    await assert.rejects(makeLayout(invalid, [count], []), /열/);
    await assert.rejects(restoreLayout(full, invalid), /열/);
  }
  for (const charts of [[], Array(7).fill(count)]) await assert.rejects(makeLayout(names, charts, []), /설정/);
  for (const patch of [
    { dimension: -1 }, { dimension: 0.1 }, { measure: 5 }, { measure: null }, { rollup: "count" },
    { color: "red" }, { title: "a".repeat(61) }, { unit: "a".repeat(13) }, { kind: "invalid" },
    { labels: 1 }, { sort: "invalid" }, { limit: 7 },
  ]) await assert.rejects(makeLayout(columns, [{ ...sales, ...patch }], []), /설정/);
  for (const filter of [[1, 1], [-1], [5], [null], [{ value: "secret" }]])
    await assert.rejects(makeLayout(columns, [sales], filter), /설정/);
  const layout = await makeLayout(columns, [sales], []);
  for (const patch of [
    { columns: ["raw label"] }, { columns: [layout.columns[0], layout.columns[0]] },
    { charts: [sales] }, { charts: [] }, { charts: [count] }, { filter_columns: [2] },
  ]) await assert.rejects(restoreLayout({ ...layout, ...patch }, columns), /설정/);
});
