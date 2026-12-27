import { strict as assert } from "node:assert";
import { test } from "node:test";
import { registerHooks } from "node:module";
const hooks = registerHooks({ resolve(name, context, next) {
  return next(["./biLayout", "./biKinds", "./biFields"].includes(name) ? name + ".ts" : name, context);
} });
const { splitPages, pageSettings, changePage, suggestPage, nextPage } = await import("../src/biPages.ts");
hooks.deregister();

const charts = Array.from({ length: 7 }, (_, i) => ({ id: i + 1, title: "항목 " + (i + 1) }));
const pages = [{ name: "합계", count: 2 }, { name: "기간", count: 4 }, { name: "상세", count: 1 }];
const sheets = splitPages(charts, pages);
const chartIds = items => items.map(page => page.charts.map(c => c.id));

test("legacy dashboards gain a single default tab without changing saved data", () => {
  const [first] = splitPages(charts.slice(0, 2));
  assert.equal(first.name, "페이지 1");
  assert.equal(pageSettings([first]), undefined);
  assert.equal(suggestPage([first]), "페이지 2");
  const added = changePage([first], 0, { kind: "add", name: "  매출  ", chart: charts[2] });
  assert.equal(added.index, 1);
  assert.deepEqual(chartIds(added.sheets), [[1, 2], [3]]);
  assert.deepEqual(pageSettings(added.sheets), [{ name: "페이지 1", count: 2 }, { name: "매출", count: 1 }]);
  const removed = changePage(added.sheets, 1, { kind: "delete" });
  assert.deepEqual(removed, { sheets: [first], index: 0 });
  assert.equal(changePage(removed.sheets, 0, { kind: "delete" }), undefined);
});

test("chart moves, page moves and field rebindings preserve page order and ownership", () => {
  const moved = changePage(sheets, 1, { kind: "transfer", chartId: 4, to: 0 });
  assert.equal(moved.index, 0);
  assert.deepEqual(chartIds(moved.sheets), [[1, 2, 4], [3, 5, 6], [7]]);
  const next = changePage(moved.sheets, 0, { kind: "reorder", to: 2 });
  assert.equal(next.index, 2);
  assert.deepEqual(chartIds(next.sheets), [[3, 5, 6], [7], [1, 2, 4]]);
  const rebound = next.sheets.flatMap(s => s.charts).map(chart => ({ ...chart, dimension: 5 }));
  const restored = splitPages(rebound, pageSettings(next.sheets));
  assert.deepEqual(restored.map(s => s.name), ["기간", "상세", "합계"]);
  assert.deepEqual(chartIds(restored), chartIds(next.sheets));
  assert.equal(restored[2].charts[2].dimension, 5);
  assert.deepEqual(pageSettings(sheets), pages);
  assert.deepEqual(chartIds(sheets), [[1, 2], [3, 4, 5, 6], [7]]);
});

test("moves reject absent charts, full targets, self drops and emptying the source", () => {
  const full = [sheets[0], { name: "전체", charts: charts.slice(0, 6) }];
  for (const [src, i, chartId, to] of [[full, 0, 1, 1], [sheets, 0, 1, 0], [sheets, 2, 7, 1],
      [sheets, 0, 1, 5], [sheets, 0, 5, 1]]) {
    assert.equal(changePage(src, i, { kind: "transfer", chartId, to }), undefined);
  }
});

test("copies have distinct chart ids and bounded unique titles even around a surrogate pair", () => {
  const title = "가".repeat(36) + "🟢";
  const renamed = changePage(sheets, 0, { kind: "rename", name: title });
  const once = changePage(renamed.sheets, 0, { kind: "duplicate", firstId: 8 });
  const twice = changePage(once.sheets, 0, { kind: "duplicate", firstId: 10 });
  assert.deepEqual(chartIds(twice.sheets), [[1, 2], [10, 11], [8, 9], [3, 4, 5, 6], [7]]);
  assert.equal(twice.sheets[2].name, "가".repeat(36) + " 사본");
  assert.equal(twice.sheets[1].name, "가".repeat(35) + " 사본 2");
  twice.sheets[1].charts[0].title = "수정";
  assert.equal(twice.sheets[0].charts[0].title, "항목 1");
  const limit = Array.from({ length: 8 }, (_, i) => ({ name: String(i), charts: [{ id: i }] }));
  assert.equal(changePage(limit, 0, { kind: "duplicate", firstId: 9 }), undefined);
  assert.equal(changePage(limit, 0, { kind: "add", name: "추가", chart: { id: 9 } }), undefined);
  for (const name of ["  ", "기간 ", "탭\t이름", title + "길어요"]) {
    assert.equal(changePage(sheets, 0, { kind: "rename", name }), undefined);
  }
});

test("manual and timed page turns wrap in both directions", () => {
  assert.equal(nextPage(2, 3, 1), 0);
  assert.equal(nextPage(0, 3, -1), 2);
  assert.equal(nextPage(0, 1, -1), 0);
  assert.equal(nextPage(3, 8, 1), 4);
});
