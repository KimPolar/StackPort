import { strict as assert } from "node:assert";
import { registerHooks } from "node:module";
import { test } from "node:test";

const hooks = registerHooks({ resolve(specifier, context, next) {
  return next(["./biAggregate", "./biChartGeometry", "./gridStatistics"].includes(specifier)
    ? specifier + ".ts" : specifier, context);
} });
const { distribution, binPredicate, inBin } = await import("../src/biDistribution.ts");
const { coordinateScale: extentScale } = await import("../src/biCoordinateGeometry.ts");
hooks.deregister();

function summary(values, bins = 3, indices, kind = "histogram", dimensions) {
  const rows = values.map((value, i) => [
    { kind: "text", value: dimensions?.[i] ?? "A" },
    typeof value === "string" ? { kind: "number", value } : value,
  ]);
  return distribution({ columns: ["group", "score"], rows }, {
    kind, dimension: kind === "histogram" ? null : 0,
    measure: 1, rollup: kind === "histogram" ? "count" : "mean", sort: "source", limit: bins,
  }, indices ?? rows.map((_, i) => i));
}

test("histograms assign interior boundaries to the right and keep the maximum in the final bin", () => {
  const stat = summary(["0", "-.50", "-1e0", ".50", "1", "1e-1", { kind: "text", value: "7" },
    { kind: "unavailable" }, { kind: "null" }, "NaN", { kind: "binary" }], 8);
  assert.equal(stat.total, "6");
  assert.equal(stat.used, 6);
  assert.equal(stat.skipped, 5);
  assert.equal(stat.totalGroups, 8);
  assert.equal(new Set(stat.groups.map(g => g.key)).size, 8);
  assert.deepEqual(stat.groups.map(g => g.rows), [[2], [], [1], [], [0, 5], [], [3], [4]]);
  assert.deepEqual(stat.groups.map(g => g.value), ["1", "0", "1", "0", "2", "0", "1", "1"]);
  assert.equal(stat.groups[0].label, "[-1, -0.75)");
  assert.equal(stat.groups[7].label, "[0.75, 1]");
  assert.equal(inBin("1.00", stat.groups[7].label), true);
  assert.equal(inBin("0.75", stat.groups[6].label), false);
  assert.equal(inBin("0.7499999999999999999999", stat.groups[6].label), true);
});

test("non-terminating edges use exact reduced fractions and selected intervals retain bounds on refresh", () => {
  const values = ["0", "1", ".333333333333333333333333", ".333333333333333333333334", ".5"];
  const { groups } = summary(values);
  assert.deepEqual(groups.map(g => g.label), ["[0, 1/3)", "[1/3, 2/3)", "[2/3, 1]"]);
  assert.deepEqual(groups.map(g => g.rows), [[0, 2], [3, 4], [1]]);
  const select = binPredicate(groups[1].label);
  assert.deepEqual(["-1", "1", "0.33", "0.34", "0.666666666666666666", "2"].filter(select), ["0.34", "0.666666666666666666"]);
  for (const label of ["abc", "[0, 1", "[3, 1)", "[3/0, 5)", "[0, NaN]", "[-1, 0]x"])
    assert.equal(inBin("0", label), false);
  assert.equal(inBin("NaN", groups[1].label), false);
});

test("numeric source rows and exact bin predicates agree for all bucket sizes and distant exponents", () => {
  for (const values of [
    ["-0.1", "-.08", "-0.001", "0", "0.01", "1e-2", "0.1"],
    ["9007199254740992", "9007199254740993", "9007199254740994"],
    ["-1e1024", "-1e-1024", "0", "1e-1024", "1e1024"],
  ]) {
    for (const count of [3, 5, 8, 10, 12]) {
      const { groups } = summary(values, count);
      assert.equal(groups.length, count);
      for (const point of groups)
        assert.deepEqual(point.rows, values.flatMap((value, i) => inBin(value, point.label) ? [i] : []));
    }
  }
});

test("filters deduplicate their input, preserve row numbers and collapse constant data", () => {
  const one = summary(["2.0", "12", "2e0"], 12, [2, 2, 0]);
  assert.deepEqual(one.groups.map(g => [g.label, g.value, g.rows]), [["[2, 2]", "2", [0, 2]]]);
  assert.equal(inBin("2e0", one.groups[0].label), true);
  const none = summary(["1", "1e9999"], 3, [1]);
  assert.equal(none.total, "0");
  assert.equal(none.skipped, 1);
  assert.deepEqual(none.groups, []);
  assert.throws(() => summary(["1"], 0), RangeError);
  assert.throws(() => summary(["1"], 13), RangeError);
  assert.throws(() => summary(Array(10001).fill("0")), RangeError);
});

test("box summaries retain exact interpolated quartiles beyond Number precision and Tukey whiskers", () => {
  const data = summary(["9007199254740992", "9007199254740993", "9007199254740994", "9007199254741004"], 3, undefined, "box");
  assert.deepEqual(data.groups[0].box, {
    min: "9007199254740992", q1: "9007199254740992.75", median: "9007199254740993.5", q3: "9007199254740996.5",
    max: "9007199254741004", low: "9007199254740992", high: "9007199254740994", outliers: 1,
    outlierValues: ["9007199254741004"],
  });
  const both = summary(["-8", "-8", "0", "0", "0", "0", "0", "0", "0", "9"], 3, undefined, "box").groups[0].box;
  assert.equal(both.outliers, 3);
  assert.deepEqual(both.outlierValues, ["-8", "9"]);
  assert.equal(both.low, "0");
  assert.equal(both.high, "0");
  const fence = summary(["-3", "0", "1", "2", "5"], 3, undefined, "box").groups[0].box;
  assert.equal(fence.outliers, 0);
});

test("range groups retain rows and exact means, skipping invalid cells and treating singletons correctly", () => {
  const result = summary(["3", "-1.1", { kind: "null" }, "4.55", "5"], 3, [0, 1, 2, 3], "range", ["A", "B", "A", "B", "B"]);
  assert.equal(result.skipped, 1);
  assert.equal(result.used, 3);
  assert.deepEqual(result.groups.map(g => [g.label, g.box.min, g.box.max, g.value, g.rows]),
    [["A", "3", "3", "3", [0]], ["B", "-1.1", "4.55", "1.725", [1, 3]]]);
  assert.equal(result.groups[0].box.median, "3");
  assert.equal(result.groups[1].box.q1, "0.3125");
});

test("distribution axes retain distinct positions for neighbouring BIGINTs and centre constant data", () => {
  const extent = extentScale(["9007199254740992", "9007199254740992.5", "9007199254740993"]);
  assert.deepEqual(extent.positions, [0, .5, 1]);
  assert.equal(extent.ticks[1].value, "9007199254740992.25");
  assert.deepEqual(extent.ticks.map(t => t.delta), ["0", "0.25", "0.5", "0.75", "1"]);
  assert.deepEqual(extentScale(["-.1"]), null);
  assert.deepEqual(extentScale(["-2.25", "-2.25"]).positions, [.5, .5]);
  assert.deepEqual(extentScale(["-4", "2", "0", "4"]).positions, [0, .75, .5, 1]);
  assert.equal(extentScale(["0", "NaN"]), null);
  assert.equal(extentScale([]), null);
});
