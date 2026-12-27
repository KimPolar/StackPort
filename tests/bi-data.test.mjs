import { strict as assert } from "node:assert";
import { registerHooks } from "node:module";
import { test } from "node:test";

const hooks = registerHooks({ resolve(specifier, context, next) {
  return next(["./biAggregate", "./gridStatistics"].includes(specifier) && context.parentURL?.includes("/src/bi")
    ? specifier + ".ts" : specifier, context);
} });
const { columnName, filterIndices, inferGrouping, optionsFor, projectedSource, snapshot } = await import("../src/biData.ts");
const { aggregate, category } = await import("../src/biAggregate.ts");
hooks.deregister();

const text = value => ({ kind: "text", value });
const num = value => ({ kind: "number", value });
const nil = { kind: "null" };
const unavailable = { kind: "unavailable" };
const field = (display, kind = "text", flags) => ({ kind, display, truncated: false, ...flags });

test("protected duplicate aliases and positional masks are excluded before a cell is read", () => {
  const seen = [];
  const source = {
    title: "결과", count: 1, masked: [4],
    columns: ["Email", " EMAIL:1 ", "email :23", "이름:2", "ignored", "email:abc", "email_verified", "이름표"],
    read: (row, column) => { seen.push(column); return text("visible " + column); },
  };
  const data = snapshot(source, "page", [" eMaIL ", "이름"]);
  assert.deepEqual(seen, [5, 6, 7]);
  assert.equal(data.omitted, 5);
  assert.deepEqual(data.columns, ["email:abc", "email_verified", "이름표"]);
  assert.deepEqual(data.rows, [[text("visible 5"), text("visible 6"), text("visible 7")]]);
  assert.throws(() => snapshot({ ...source, columns: ["EMAIL:1"] }, "page", ["email"]), /마스킹/);
  assert.deepEqual(seen, [5, 6, 7]);
});

test("refresh applies displayed projection order, remaps raw masks and clears page selection", () => {
  const columns = ["id", "hidden", "name", "amount"];
  const source = {
    title: "선택 열", columns: ["amount", "id", "name"], count: 1, offset: 100, selected: new Set([0]),
    read: () => assert.fail("used old snapshot"),
    sqlite: { profileId: "fixture", query: { kind: "sql", sql: "private_sql" }, schema: columns, projection: [3, 0, 2] },
  };
  const page = {
    columns, page: 0, has_more: false, masked_columns: [1, 2],
    rows: [
      [field("41", "integer"), field("private_hidden"), field("private_name"), field("9007199254740993", "integer")],
      [field("42", "integer"), field("private_hidden"), field("private_name"), field("-0.001", "real")],
    ],
  };
  const live = projectedSource(source, page);
  assert.equal(live.selected, undefined);
  assert.deepEqual(live.masked, [2]);
  const data = snapshot(live, "dataset", []);
  assert.deepEqual(data.columns, ["amount", "id"]);
  assert.deepEqual(data.rows, [[num("9007199254740993"), num("41")], [num("-0.001"), num("42")]]);
  assert.deepEqual(data.rowNumbers, [1, 2]);
  assert.equal(data.scope, "dataset");
  assert.doesNotMatch(JSON.stringify(data), /private_|profileId/);
  const both = projectedSource({ ...source, masked: [0] }, page);
  assert.deepEqual(both.masked, [0, 2]);
  assert.deepEqual(snapshot(both, "dataset", []).columns, ["id"]);
  const allMasked = projectedSource({ ...source, masked: [0, 1] }, page);
  assert.throws(() => snapshot(allMasked, "dataset", []), /마스킹/);
});

test("refresh fails closed on partial pages, reordered columns and changes to hidden fields", () => {
  const source = {
    title: "source", columns: ["city"], count: 0, read: () => nil,
    sqlite: { schema: ["city", "code"], projection: [0] },
  };
  const page = { columns: ["city", "code"], rows: [], page: 0, has_more: false };
  assert.throws(() => projectedSource({ ...source, sqlite: undefined }, page), /전체/);
  for (const partial of [{ has_more: true }, { page: 1 }]) {
    assert.throws(() => projectedSource(source, { ...page, ...partial }), /전체/);
  }
  for (const columns of [["code", "city"], ["city", "other"], ["city"], ["city", "code", "more"]]) {
    assert.throws(() => projectedSource(source, { ...page, columns }), /조회 열/);
  }
  assert.throws(() => projectedSource({ ...source, columns: ["code"] }, page), /조회 열/);
  for (const projection of [[], [0, 1], [-1], [99]]) {
    assert.throws(() => projectedSource({ ...source, sqlite: { ...source.sqlite, projection } }, page), /조회 열/);
  }
  for (const row of [[field("city")], [field("city"), field("code"), field("extra")]]) {
    assert.throws(() => projectedSource(source, { ...page, rows: [row] }), /조회 열/);
  }
});

test("selected snapshots preserve source row numbers for drill-down and remove incomplete preview data", () => {
  const rows = [
    [num("3"), text("서울"), { kind: "binary", value: "private_blob" }],
    [num("123"), text("private_row"), nil],
    [num("4"), text("서울"), { kind: "unavailable", value: "private_preview" }],
    [num("5"), nil, text(undefined)],
  ];
  const source = {
    title: "selected", columns: ["양", "양", ""], count: rows.length, selected: new Set([3, 0, 2, 7]),
    read: (row, column) => rows[row][column],
  };
  const data = snapshot(source, "selected", []);
  assert.deepEqual(data.rowNumbers, [1, 3, 4]);
  assert.equal(data.scope, "selected");
  assert.equal(data.missing, 3);
  assert.deepEqual(data.rows.map(row => row[2]), [unavailable, unavailable, unavailable]);
  assert.doesNotMatch(JSON.stringify(data), /private/);
  assert.deepEqual(data.columns.map((_, i) => columnName(data, i)), ["양 (1열)", "양 (2열)", "열 3"]);
  const selected = filterIndices(data, [{ column: 1, values: [category(text("서울"))] }]);
  const report = aggregate(data, inferGrouping(data, false), selected);
  assert.equal(report.total, "7");
  assert.deepEqual(report.groups[0].rows.map(i => data.rowNumbers[i]), [1, 3]);
  assert.deepEqual(snapshot(source, "page", []).rowNumbers, [1, 2, 3, 4]);
  assert.deepEqual(snapshot({ ...source, selected: undefined }, "selected", []).rows, []);
});

test("drill-down uses absolute grid numbers but reads and selects by local page index", () => {
  const rows = [text("A"), text("B"), text("A"), text("C")];
  for (const offset of [25, 50, 100, 300]) {
    const source = { title: "page", columns: ["name"], count: rows.length, offset,
      selected: new Set([0, 2, 3]), read: row => rows[row] };
    const page = snapshot(source, "page", []);
    assert.deepEqual(page.rowNumbers, [1, 2, 3, 4].map(n => offset + n));
    const data = snapshot(source, "selected", []);
    assert.deepEqual(data.rowNumbers, [offset + 1, offset + 3, offset + 4]);
    const result = aggregate(data, inferGrouping(data, false));
    assert.deepEqual(result.groups[0].rows.map(i => data.rowNumbers[i]), [offset + 1, offset + 3]);
  }
});

test("SQLite truncation, lossy text and binary previews are unavailable, SQL NULL is still filterable", () => {
  const columns = ["result"];
  const source = { columns, sqlite: { schema: columns, projection: [0] } };
  const result = { columns, page: 0, has_more: false, rows: [
    [field("secret", "text", { truncated: true })], [field("secret", "text", { lossy_text: true })],
    [field("secret", "blob")], [field("NULL", "null")], [field("NULL")], [field("")],
  ] };
  const data = snapshot(projectedSource(source, result), "dataset", []);
  assert.equal(data.missing, 3);
  assert.doesNotMatch(JSON.stringify(data), /secret/);
  assert.deepEqual(optionsFor(data, 0, "").options, [category(nil), category(text("NULL")), category(text(""))]);
  assert.deepEqual(filterIndices(data, [{ column: 0, values: [category(nil)] }]), [3]);
  assert.deepEqual(filterIndices(data, [{ column: 0, values: [category(text("NULL"))] }]), [4]);
});

test("shared filters accept any selected value within a column and require every filtered column", () => {
  const data = { columns: ["region", "level"], rows: [
    [text("서울"), num("1")], [text("부산"), num("1.00")], [text("광주"), num("1")],
    [text("부산"), text("1")], [text("서울"), unavailable], [text("서울"), num("2")],
  ] };
  const regions = { column: 0, values: [category(text("서울")), category(text("부산"))] };
  const levels = { column: 1, values: [category(num("1"))] };
  assert.deepEqual(filterIndices(data, []), [0, 1, 2, 3, 4, 5]);
  assert.deepEqual(filterIndices(data, [regions]), [0, 1, 3, 4, 5]);
  assert.deepEqual(filterIndices(data, [regions, levels]), [0, 1]);
  assert.deepEqual(filterIndices(data, [levels, regions]), [0, 1]);
  assert.deepEqual(optionsFor(data, 1, "").options, [category(num("1")), category(text("1")), category(num("2"))]);
});

test("search limits distinct matching options and can find a value past the first 200", () => {
  const data = { columns: ["region"], rows: Array.from({ length: 200 }, (_, i) => [text("region " + i)]) };
  data.rows.push([text("region 0")], [unavailable]);
  assert.equal(optionsFor(data, 0, "").limited, false);
  data.rows.push([text("서울 GangNam")]);
  const all = optionsFor(data, 0, "");
  assert.equal(all.limited, true);
  assert.equal(all.options.length, 200);
  assert.deepEqual(optionsFor(data, 0, "  GANGnam "), { limited: false, options: [category(text("서울 GangNam"))] });
  assert.deepEqual(optionsFor(data, 0, "missing"), { limited: false, options: [] });
  const saved = category(text("서울 GangNam"));
  data.rows.splice(200, 0, [text("other")]);
  const pinned = optionsFor(data, 0, "", saved.key);
  assert.equal(pinned.options.length, 200);
  assert.deepEqual(pinned.options.at(-1), saved);
  assert.equal(pinned.limited, true);
  assert.equal(optionsFor(data, 0, "region", saved.key).options.some(option => option.key === saved.key), false);
  data.rows.pop();
  assert.equal(optionsFor(data, 0, "", saved.key).options.some(option => option.key === saved.key), false);
});

test("snapshot rejects oversized data before reading cells and accepts exact limits", () => {
  const columns = Array.from({ length: 128 }, (_, i) => String(i));
  const source = { title: "bounded", columns, count: 10_000, read: () => assert.fail("unexpected read") };
  assert.throws(() => snapshot({ ...source, count: 10_001 }, "page", []), /10,000/);
  assert.throws(() => snapshot({ ...source, columns: [...columns, "129"] }, "page", []), /128/);
  const data = snapshot({ ...source, selected: new Set([9999]), read: () => nil }, "selected", []);
  assert.deepEqual(data.rowNumbers, [10_000]);
  assert.equal(data.rows[0].length, 128);
});

test("grouping defaults use separate categorical and numeric fields, with safe fallbacks", () => {
  const data = { columns: ["id", "team", "day", "amount"], rows: [
    [nil, nil, unavailable, nil], [num("7"), text("개발"), { kind: "other", value: "2026-01-01" }, num("4")],
  ] };
  const defaults = { dimension: 1, measure: 3, rollup: "sum", sort: "desc", limit: 8 };
  assert.deepEqual(inferGrouping(data, false), defaults);
  assert.deepEqual(inferGrouping(data, true), { ...defaults, dimension: 2, measure: 0 });
  assert.deepEqual(inferGrouping({ columns: ["amount"], rows: [[num("42")]] }, false),
    { ...defaults, dimension: null, measure: 0 });
  assert.deepEqual(inferGrouping({ columns: ["team"], rows: [[text("A")]] }, false),
    { ...defaults, dimension: 0, measure: null, rollup: "count" });
  assert.deepEqual(inferGrouping({ columns: ["team"], rows: [] }, false),
    { ...defaults, dimension: null, measure: null, rollup: "count" });
});
