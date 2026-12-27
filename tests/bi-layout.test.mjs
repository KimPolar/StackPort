import { strict as assert } from "node:assert";
import { test } from "node:test";
import { registerHooks } from "node:module";
const hooks = registerHooks({ resolve(name, context, next) {
  return next(name === "./biKinds" || name === "./biFields" ? name + ".ts" : name, context);
} });
const { makeLayout, restoreLayout } = await import("../src/biLayout.ts");
const { kinds, chartFamilies, changeAppearance, validAppearance } = await import("../src/biKinds.ts");
const { changesFilter } = await import("../src/biFields.ts");
hooks.deregister();

const sales = {
  id: 82, title: "지역별 매출", kind: "donut", unit: "원", labels: false, color: "#157b69",
  dimension: 3, measure: 1, rollup: "sum", sort: "desc", limit: 8,
};
const count = {
  id: 7, title: "", kind: "kpi", unit: "", labels: true, color: "#486cc6",
  dimension: null, measure: null, rollup: "count", sort: "source", limit: 3,
};
const columns = ["ignored", "amount", "ignored", "region", "day"];

test("pages store only boundaries and names and rebind every chart, shared filter and calculation", async () => {
  const fields = [{ name: "조정 금액", kind: "math", column: 1, op: "multiply", operand: { literal: "2" } }];
  const controls = [{ column: 5, mode: "number", name: "금액" }];
  const pages = [{ name: "개요", count: 6 }, { name: "매출", count: 1 }];
  const input = pages.map(page => ({ ...page, active: true, rows: ["private"], toJSON() { return "private"; } }));
  const charts = [...Array(6).fill(count), { ...sales, measure: 5 }];
  const layout = await makeLayout(columns, charts, [5], fields, controls, input);
  assert.deepEqual(layout.pages, pages);
  assert.doesNotMatch(JSON.stringify(layout), /private|active|region|amount/);
  const next = ["amount", "region", "extra"];
  const restored = await restoreLayout(layout, next);
  assert.deepEqual(restored.pages, pages);
  assert.deepEqual(restored.charts.at(-1), { ...sales, id: 7, dimension: 1, measure: 3 });
  assert.deepEqual(restored.controls, [{ ...controls[0], column: 3 }]);
  assert.deepEqual(await makeLayout(next, restored.charts, restored.filterColumns, restored.fields, restored.controls, restored.pages), layout);
  await assert.rejects(restoreLayout(layout, ["amount"]), /필요한 열/);
  await assert.rejects(restoreLayout(layout, next, ["조정 금액"]), /마스킹/);
  const text = [{ name: "조정 금액", kind: "convert", column: 1, format: "text" }];
  await assert.rejects(makeLayout(columns, charts, [], text, [], pages), /숫자/);
  await assert.rejects(restoreLayout({ ...layout, fields: text }, next), /숫자/);
});

test("legacy pages stay sparse and custom single-page names and all 48 charts survive", async () => {
  const original = await makeLayout(columns, [sales], []);
  assert.deepEqual(await makeLayout(columns, [sales], [], [], [], []), original);
  assert.deepEqual(await restoreLayout({ ...original, pages: [] }, columns), await restoreLayout(original, columns));
  const single = [{ name: "🗓".repeat(20), count: 1 }];
  const named = await makeLayout(columns, [sales], [], [], [], single);
  assert.deepEqual((await restoreLayout(named, columns)).pages, single);
  const pages = ["A", "a", "B", "C", "D", "E", "F", "G"].map(name => ({ name, count: 6 }));
  const charts = Array.from({ length: 48 }, (_, i) => ({ ...sales, title: String(i) }));
  const layout = await makeLayout(columns, charts, [], [], [], pages);
  const restored = await restoreLayout(layout, columns);
  assert.deepEqual(restored.pages, pages);
  assert.deepEqual(restored.charts, charts.map((chart, i) => ({ ...chart, id: i + 1 })));
  for (const missing of [[], undefined]) await assert.rejects(restoreLayout({ ...layout, pages: missing }, columns), /설정/);
});

test("page boundaries must cover all charts exactly and reject malformed names and counts", async () => {
  const page = { name: "개요", count: 1 };
  const legacy = await makeLayout(columns, [sales], []);
  const check = async (pages, n = 1) => {
    await assert.rejects(makeLayout(columns, Array(n).fill(sales), [], [], [], pages), /설정/);
    await assert.rejects(restoreLayout({ ...legacy, charts: Array(n).fill(legacy.charts[0]), pages }, columns), /설정/);
  };
  for (const pages of [
    null, {}, [null], [undefined], new Array(1), [page, { name: "상세", count: 1 }],
    ...["", " 앞", "뒤 ", "탭\t문자", "🗓".repeat(21), "a".repeat(41), false, null].map(name => [{ ...page, name }]),
    ...["1", null, -1, 0, 0.5, 2].map(count => [{ ...page, count }]),
  ]) await check(pages);
  await check([page], 2);
  await check([page, page], 2);
  await check([{ ...page, count: 7 }], 7);
  await check([{ ...page, count: 0 }, { ...page, name: "상세" }]);
  await check([{ ...page, count: 0.5 }, { name: "상세", count: 0.5 }]);
  await check(Array.from({ length: 9 }, (_, i) => ({ name: String(i), count: 1 })), 9);
});

test("named filters keep their modes across column and calculated-field packing without persisting selected values", async () => {
  const fields = [
    { name: "연월일", kind: "date", column: 4, part: "day" },
    { name: "환산", kind: "math", column: 1, op: "multiply", operand: { literal: "7" } },
  ];
  const controls = [
    { column: 5, mode: "date", name: "영업일" },
    { column: 6, mode: "number", name: "" },
    { column: 3, mode: "value", name: "지점" },
  ];
  const transient = controls.map(item => ({ ...item, lower: "private", values: ["private"], toJSON: () => "private" }));
  const layout = await makeLayout(columns, [sales], [6, 3, 5], fields, transient);
  assert.doesNotMatch(JSON.stringify(layout), /private|lower|values/);
  assert.deepEqual(layout.controls.map(c => c.column), [3, 4, 0]);
  const next = ["day", "region", "amount"];
  const restored = await restoreLayout(layout, next);
  assert.deepEqual(restored.controls, controls.map((c, i) => ({ ...c, column: [3, 4, 1][i] })));
  assert.deepEqual(await makeLayout(next, restored.charts, restored.filterColumns, restored.fields, restored.controls), layout);
  for (const [index, mode] of [[0, "number"], [1, "date"]]) {
    const bad = structuredClone(layout);
    bad.controls[index].mode = mode;
    await assert.rejects(restoreLayout(bad, columns), /계산 필드/);
  }
});

test("unnamed legacy filters remain sparse and invalid control definitions cannot be saved or restored", async () => {
  const legacy = await makeLayout(columns, [sales], [3, 4]);
  const valid = { column: 3, mode: "value", name: "서버" };
  assert.ok(!("controls" in legacy));
  assert.ok(!("controls" in await restoreLayout(legacy, columns)));
  for (const list of [
    [valid, valid], [valid, { ...valid, column: 4 }], [{ ...valid, column: 1 }], [{ ...valid, mode: "raw" }],
    ...["앞 ", "뒤\n끝", "🗓".repeat(25), null].map(name => [{ ...valid, name }]),
  ]) await assert.rejects(makeLayout(columns, [sales], [3, 4], [], list));
  for (const controls of [null, {}, [null], [{ ...valid, column: 1 }], [{ ...valid, column: 0, name: "\uFEFF비공개" }]]) {
    await assert.rejects(restoreLayout({ ...legacy, controls }, columns));
  }
});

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

test("only compatible tooltip, legend and grid options survive a change of chart kind", async () => {
  for (const kind of Object.keys(kinds)) {
    const movable = ["pie", "donut", "treemap"].includes(kind);
    const legend = movable || ["pareto", "waterfall", "box", "range", "heatmap"].includes(kind);
    const grid = !["table", "funnel", "pie", "donut", "treemap", "kpi", "heatmap", "map"].includes(kind);
    for (const tooltip of [undefined, "rows", "off"]) {
      for (const placement of [undefined, "left", "hidden"]) {
        const previous = { grid: false, legend: placement, tooltip };
        const next = { ...previous, ...changeAppearance(kind, previous), kind };
        assert.equal(next.legend, (placement === "left" ? movable : legend) ? placement : undefined, kind);
        assert.equal(next.grid, grid ? false : undefined, kind);
        assert.equal(next.tooltip, tooltip, kind);
        assert.ok(validAppearance(next));
      }
    }
  }
  const stored = await makeLayout(columns, [sales], []);
  assert.equal(Object.hasOwn(stored.charts[0], "tooltip"), false);
  for (const bad of [{ tooltip: "default" }, { tooltip: null }, { tooltip: { text: "private" } },
    { legend: "right" }, { legend: false }, { grid: true }, { grid: false }, { grid: null },
    { kind: "bar", legend: "hidden" }, { kind: "pareto", legend: "left" }]) {
    await assert.rejects(makeLayout(columns, [{ ...sales, ...bad }], []), /설정/);
    await assert.rejects(restoreLayout({ ...stored, charts: [{ ...stored.charts[0], ...bad }] }, columns), /설정/);
  }
});

test("every picker kind round-trips, rebinding both axes and measures by their original names", async () => {
  const list = chartFamilies.flatMap(([, names]) => names);
  assert.equal(list.length, 21);
  assert.deepEqual([...list].sort(), Object.keys(kinds).sort());
  const names = ["secret_x", "secret_y", "secret_value"];
  for (const kind of list) {
    const paired = ["heatmap", "map", "bubble", "scatter"].includes(kind);
    const chart = { ...sales, kind, dimension: 0, measure: 2, tooltip: paired ? "off" : "rows" };
    if (["pie", "donut", "treemap"].includes(kind)) chart.legend = "left";
    if (["pareto", "waterfall", "box", "range", "heatmap"].includes(kind)) chart.legend = "hidden";
    if (!["table", "funnel", "pie", "donut", "treemap", "kpi", "heatmap", "map"].includes(kind)) chart.grid = false;
    if (paired) chart.axis = 1;
    if (kind === "scatter") Object.assign(chart, { rollup: "count", measure: null });
    if (kind === "histogram") Object.assign(chart, { dimension: null, rollup: "count" });
    if (kind === "box" || kind === "range") chart.rollup = "mean";
    const layout = await makeLayout(names, [{ ...chart, tooltipText: "secret", hovered: ["secret"] }], [0, 1]);
    assert.doesNotMatch(JSON.stringify(layout), /secret/);
    const target = [names[1], names[2], names[0]];
    const restored = await restoreLayout(layout, target);
    assert.deepEqual(restored, { charts: [{ ...chart, id: 1, dimension: kind === "histogram" ? null : 2,
      measure: kind === "scatter" ? null : 1, ...(paired && { axis: 0 }) }], filterColumns: [2, 0] }, kind);
    assert.deepEqual(await makeLayout(target, restored.charts, restored.filterColumns), layout);
  }
});

test("dependent calculations persist only typed settings and rebind after a source permutation", async () => {
  const names = ["secret_day", "secret_unused", "secret_quantity", "secret_price"];
  const fields = [
    { name: "금액", kind: "math", column: 3, op: "multiply", operand: { column: 2 } },
    { name: "월", kind: "date", column: 0, part: "month" },
    { name: "등급", kind: "condition", column: 4, op: "gte", operand: { literal: "100.25" }, yes: "높음", no: "낮음" },
    { name: "월 매출", kind: "window", column: 4, rollup: "sum", partition: 5 },
    { name: "표시", kind: "convert", column: 7, format: "text" },
  ];
  const extra = { sql: "secret", rows: ["secret row"], toJSON() { return "secret field"; } };
  const chart = { ...sales, kind: "heatmap", dimension: 5, axis: 6, measure: 4 };
  const layout = await makeLayout(names, [chart], [8], [
    { ...fields[0], ...extra, operand: { ...fields[0].operand, ...extra } }, ...fields.slice(1),
  ]);
  assert.equal(layout.columns.length, 3);
  assert.doesNotMatch(JSON.stringify(layout), /secret/i);
  assert.deepEqual(layout.fields[0].operand, { column: 1 });
  assert.equal(layout.fields[2].column, 3);
  const next = [names[2], names[0], names[3]];
  const restored = await restoreLayout(layout, next);
  assert.deepEqual(restored, {
    charts: [{ ...chart, id: 1, dimension: 4, axis: 5, measure: 3 }], filterColumns: [7],
    fields: [
      { ...fields[0], column: 2, operand: { column: 0 } }, { ...fields[1], column: 1 },
      { ...fields[2], column: 3 }, { ...fields[3], column: 3, partition: 4 }, { ...fields[4], column: 6 },
    ],
  });
  assert.deepEqual(await makeLayout(next, restored.charts, restored.filterColumns, restored.fields), layout);
  await assert.rejects(restoreLayout(layout, next.slice(1)), /필요한 열/);
  await assert.rejects(restoreLayout(layout, [...next, "월"]), /다른 계산 필드/);
  await assert.rejects(restoreLayout(layout, next, ["금액"]), /마스킹/);
});

test("calculated fields forbid cycles, unknown operations, ambiguous definitions and malformed literals", async () => {
  const field = { name: "나누기", kind: "math", column: 0, op: "divide", operand: { literal: "0.5" } };
  const layout = await makeLayout(["raw"], [count], [], [field]);
  assert.equal(layout.columns.length, 1);
  for (const patch of [
    { name: "  " }, { name: " label" }, { name: "A".repeat(49) }, { column: 1 }, { column: -1 },
    { operand: { column: 1 } }, { operand: { column: 0, literal: "1" } }, { operand: null },
    ...["", "9".repeat(65), "0", "-0.00", "12E5", "4.", "NaN", "1+1", "1\n"].map(literal => ({ operand: { literal } })),
    { kind: "condition", op: "eq", yes: "X", no: "X" }, { kind: "window", rollup: "mean", partition: 1 },
    { kind: "convert", format: "integer" }, { kind: "date", part: "abc" }, { op: "valueOf" }, { kind: "sql" },
  ]) {
    const bad = [{ ...field, ...patch }];
    await assert.rejects(makeLayout(["raw"], [count], [], bad));
    await assert.rejects(restoreLayout({ ...layout, fields: bad }, ["raw"]));
  }
  await assert.rejects(makeLayout(["raw"], [count], [], [{ ...field, name: "raw" }]));
  await assert.rejects(makeLayout(["raw"], [count], [], [field, field]));
  await assert.rejects(restoreLayout({ ...layout, fields: null }, ["raw"]));
  const full = Array.from({ length: 13 }, (_, i) => ({ ...field, name: String(i), column: i }));
  await assert.rejects(makeLayout(["raw"], [count], [], full));
  assert.equal((await makeLayout(["raw"], [count], [], full.slice(0, 12))).fields.length, 12);
});

test("a calculation used by a numeric operation or chart cannot change to text", async () => {
  const field = { name: "금액", column: 1, kind: "convert", format: "number" };
  const chart = { ...sales, measure: columns.length };
  const layout = await makeLayout(columns, [chart], [], [field]);
  layout.fields[0].format = "text";
  await assert.rejects(restoreLayout(layout, columns), /숫자/);
  const text = { ...field, format: "text" };
  const formula = { name: "곱", column: 1, kind: "math", op: "multiply", operand: { column: columns.length } };
  await assert.rejects(makeLayout(columns, [sales], [], [text, formula]), /숫자/);
  await assert.rejects(makeLayout(columns, [{ ...chart, kind: "bubble", dimension: 3, axis: 5 }], [], [text]), /숫자/);
  assert.ok(await makeLayout(columns, [{ ...chart, rollup: "distinct" }], [], [text]));
  const grade = { name: "등급", kind: "condition", column: 1, op: "gte", operand: { literal: "100" }, yes: "높음", no: "낮음" };
  assert.ok(changesFilter(grade, { ...grade, yes: "고액" }));
  assert.ok(changesFilter(field, text));
  assert.equal(changesFilter(grade, { ...grade, operand: { literal: "300" } }), false);
});

test("malformed axes and incompatible chart aggregations are rejected", async () => {
  for (const patch of [
    { kind: "map" }, { kind: "map", axis: 3 }, { kind: "bubble", axis: 5 },
    { kind: "heatmap", axis: null }, { kind: "box", axis: 2, rollup: "mean" },
    { kind: "scatter", axis: 2 }, { kind: "bubble", axis: 2, rollup: "mean" },
    { kind: "histogram", dimension: null }, { kind: "histogram", rollup: "count" },
    { kind: "box" }, { kind: "range" }, { kind: "pareto", sort: "asc" },
  ]) await assert.rejects(makeLayout(columns, [{ ...sales, ...patch }], []), /설정/);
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
