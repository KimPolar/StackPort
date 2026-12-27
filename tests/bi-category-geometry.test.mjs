import { strict as assert } from "node:assert";
import { registerHooks } from "node:module";
import { test } from "node:test";

const hook = registerHooks({
  resolve(name, context, next) {
    return next(name === "./biChartGeometry" && context.parentURL?.endsWith("/src/biCategoryGeometry.ts")
      ? name + ".ts" : name, context);
  },
});
const { waterfallSteps, paretoSteps, funnelStages, treemapLayout, radarAxes } = await import("../src/biCategoryGeometry.ts");
hook.deregister();

const bounds = { x: 15, y: 23, width: 287, height: 241 };
const close = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-9, actual + " vs " + expected);

test("treemap preserves group order, proportional areas, exact bounds and empty groups", () => {
  for (const raw of [["3"], ["0", "1", "0", "9"], ["5.125", "2", "3.5", "0.25", "4.375"],
    Array.from({ length: 12 }, (_, i) => String(i + 1))]) {
    const cells = treemapLayout(raw, bounds);
    const total = raw.reduce((sum, value) => sum + Number(value), 0);
    assert.equal(cells.length, raw.length);
    for (const [i, { x, y, width, height }] of cells.entries()) {
      close(width * height / (bounds.width * bounds.height), Number(raw[i]) / total);
      assert.ok(x >= bounds.x && y >= bounds.y && width >= 0 && height >= 0);
      assert.ok(x + width <= bounds.x + bounds.width + 1e-9 && y + height <= bounds.y + bounds.height + 1e-9);
      for (const other of cells.slice(i + 1)) {
        const dx = Math.min(x + width, other.x + other.width) - Math.max(x, other.x);
        const dy = Math.min(y + height, other.y + other.height) - Math.max(y, other.y);
        assert.ok(dx < 1e-9 || dy < 1e-9, "overlapping tiles");
      }
    }
  }
  assert.deepEqual(treemapLayout(["0", "7", "3"], bounds).map(cell => cell.percent), ["0%", "70%", "30%"]);
});

test("waterfall computes signed running balances in exact decimals and crosses zero", () => {
  const steps = waterfallSteps(["0.1", "0.20", "-0.4", "-0.1", "0.2", "0"]);
  assert.deepEqual(steps.totals, ["0.1", "0.3", "-0.1", "-0.2", "0", "0"]);
  assert.deepEqual(steps.axis.positions.map(n => Math.sign(n - steps.axis.zero)), [1, 1, -1, -1, 0, 0]);
  assert.deepEqual(waterfallSteps(["9007199254740993", "-9007199254740993"]).totals, ["9007199254740993", "0"]);
  assert.deepEqual(waterfallSteps(["0", "0"]).totals, ["0", "0"]);
  assert.equal(waterfallSteps(["9007199254740992", "1"]), null);
});

test("Pareto cumulative labels are calculated before rounding and reach exactly 100%", () => {
  const steps = paretoSteps(["1", "1", "1", "0"]);
  assert.deepEqual(steps.map(s => s.percent), ["33.3%", "66.7%", "100%", "100%"]);
  close(steps[1].position, 2 / 3);
  assert.equal(steps.at(-1).position, 1);
  assert.equal(paretoSteps(["10000", "1"])[0].percent, ">99.9%");
  assert.deepEqual(paretoSteps(["2" + "0".repeat(399), "1" + "0".repeat(399)]), paretoSteps(["2", "1"]));
});

test("funnel stage widths follow the largest stage, ratios use the first without dividing by zero", () => {
  const stages = funnelStages(["25", "100", "0", "5"]);
  assert.deepEqual(stages.map(s => s.width), [.25, 1, 0, .05]);
  assert.deepEqual(stages.map(s => s.percent), ["100%", "400%", "0%", "20%"]);
  assert.deepEqual(funnelStages(["0", "1"]).map(s => s.percent), ["—", "—"]);
  assert.deepEqual(funnelStages(["10000", "9999", "1", "10001"]).map(s => s.percent),
    ["100%", ">99.9%", "<0.1%", ">100%"]);
});

test("radar spokes are evenly spaced and preserve magnitude on a common zero-based scale", () => {
  assert.equal(radarAxes(["1", "2"]), null);
  const { axes, ticks } = radarAxes(["4", "3", "2", "0"]);
  assert.deepEqual(axes.map(a => a.position), [1, .75, .5, 0]);
  assert.equal(ticks[0].value, "0");
  close(axes[0].dy, -1);
  close(axes[1].dx, 1);
  close(axes[2].dy, 1);
  close(axes[3].dx, -1);
});

test("invalid decimals, negative proportional inputs and collapsed scales never yield misleading shapes", () => {
  for (const raw of [[], ["1", "NaN", "2"], ["0", "2", "-0.01"], ["1", "0", "0." + "0".repeat(20) + "1"]]) {
    assert.equal(treemapLayout(raw, bounds), null);
    assert.equal(paretoSteps(raw), null);
    assert.equal(funnelStages(raw), null);
    assert.equal(radarAxes(raw), null);
  }
  assert.equal(treemapLayout(["0"], bounds), null);
  assert.equal(paretoSteps(["0"]), null);
  assert.equal(funnelStages(["0"]), null);
  assert.equal(waterfallSteps(["1", "1e600"]), null);
});
