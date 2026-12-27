import { strict as assert } from "node:assert";
import { test } from "node:test";
import { printPlan, collectPlots } from "../src/biPrint.ts";

const pages = [1, 6, 2, 5].map((count, index) => ({ name: "페이지 " + (index + 1), count, skip: "private" }));

test("a dashboard tab always begins a new physical sheet, with four charts per sheet", () => {
  const all = printPlan(pages, 2, "all", new Set());
  assert.equal(all.sheetCount, 6);
  assert.equal(all.chartCount, 14);
  assert.deepEqual(all.entries.map(({ start, end }) => [start, end]), [[1, 1], [2, 3], [4, 4], [5, 6]]);
  const current = printPlan(pages, 1, "current", new Set([0, 3]));
  assert.deepEqual(current.entries, [{ index: 1, name: "페이지 2", count: 6, start: 1, end: 2 }]);
  const max = printPlan(Array.from({ length: 8 }, () => pages[1]), 0, "all", new Set());
  assert.equal(max.sheetCount, 16);
  assert.equal(max.chartCount, 48);
});

test("a non-contiguous print job excludes the active page and serializes only slices in tab order", async () => {
  const plan = printPlan(pages, 1, "selected", new Set([3, 2, 12, 0]));
  const progress = [];
  const { charts, pages: metadata } = await collectPlots(plan, (i, j) => [i, j],
    async (name, index) => progress.push([name, index]), new AbortController().signal);
  assert.equal(plan.sheetCount, 4);
  assert.deepEqual(charts, [[0, 0], [2, 0], [2, 1], [3, 0], [3, 1], [3, 2], [3, 3], [3, 4]]);
  assert.deepEqual(metadata, [pages[0], pages[2], pages[3]].map(({ name, count }) => ({ name, count })));
  assert.equal(progress.length, charts.length);
  assert.deepEqual(progress.at(-1), ["페이지 4", 8]);
});

test("empty, failed and cancelled selections do not yield a partial document", async () => {
  const empty = printPlan(pages, 0, "selected", new Set());
  const plan = printPlan(pages, 0, "all", new Set());
  const controller = new AbortController();
  const seen = [];
  function render(index) {
    seen.push(index);
    if (index === 2) throw new Error("잘못된 차트");
    return index;
  }
  await assert.rejects(collectPlots(empty, render, async () => {}, controller.signal), /선택/);
  assert.equal(seen.length, 0);
  await assert.rejects(collectPlots(plan, render, async () => {}, controller.signal), /잘못된 차트/);
  assert.deepEqual(seen, [0, 1, 1, 1, 1, 1, 1, 2]);
  seen.length = 0;
  await assert.rejects(collectPlots(plan, render, async (_, at) => {
    if (at === 3) controller.abort();
  }, controller.signal), { name: "AbortError" });
  assert.deepEqual(seen, [0, 1]);
  await assert.rejects(collectPlots(plan, render, async () => {}, controller.signal), { name: "AbortError" });
  assert.equal(seen.length, 2);
});
