import { strict as assert } from "node:assert";
import { registerHooks } from "node:module";
import { test } from "node:test";

const hooks = registerHooks({ resolve(name, context, next) {
  return next(name === "./biChartGeometry" && context.parentURL?.endsWith("/src/biCoordinateGeometry.ts")
    ? name + ".ts" : name, context);
} });
const { bubbleRadii, coordinateScale, heatScale, worldCoordinates } = await import("../src/biCoordinateGeometry.ts");
hooks.deregister();

test("scatter spans the observed domain and retains exact axis ticks above the safe integer range", () => {
  const scale = coordinateScale(["9007199254740994", "9007199254740993", "9007199254740995"]);
  assert.deepEqual(scale.positions, [.5, 0, 1]);
  assert.deepEqual(scale.ticks.map(t => t.value), [
    "9007199254740993", "9007199254740993.5", "9007199254740994", "9007199254740994.5", "9007199254740995",
  ]);
  assert.deepEqual(scale.ticks.map(t => t.delta), ["0", "0.5", "1", "1.5", "2"]);
  assert.deepEqual(coordinateScale(["-2.5", "-2.50"]), {
    ticks: [{ position: .5, value: "-2.5", delta: "0" }], positions: [.5, .5],
  });
  assert.deepEqual(coordinateScale(["-0.1", "0.3", "0"]).positions, [0, 1, .25]);
  assert.equal(coordinateScale(["0", "0.0000000000001", "1"]), null);
});

test("bubble weight is proportional to area and zero is distinct from a positive radius", () => {
  assert.deepEqual(bubbleRadii(["0", "1", "4", "16", "1"], 20), [0, 5, 10, 20, 5]);
  assert.deepEqual(bubbleRadii(["0", "0"], 10), [0, 0]);
  for (const prefix of ["0." + "0".repeat(400), ""]) {
    const suffix = prefix ? "" : "0".repeat(400);
    assert.deepEqual(bubbleRadii([prefix + "2" + suffix, prefix + "8" + suffix], 18), [9, 18]);
  }
  assert.equal(bubbleRadii(["1", "-1"], 20), null);
  assert.equal(bubbleRadii(["0.0000000000001", "1"], 20), null);
});

test("longitude and latitude project from the map's northwest without accepting rounded out-of-range input", () => {
  assert.deepEqual(worldCoordinates("-180", "90"), { x: 0, y: 0 });
  assert.deepEqual(worldCoordinates("180", "-90"), { x: 360, y: 180 });
  assert.deepEqual(worldCoordinates("0", "0"), { x: 180, y: 90 });
  assert.deepEqual(worldCoordinates("126", "36"), { x: 306, y: 54 });
  for (const [lon, lat] of [["181", "0"], ["-180.00000000000000001", "0"], ["50", "90.000000000000000001"], ["50", "-91"]]) {
    assert.equal(worldCoordinates(lon, lat), null);
  }
});

test("heatmap diverges at zero and keeps independent signed endpoints and equal colors for equal values", () => {
  assert.deepEqual(heatScale(["-0.2", "0", "12", "-0.10", "3", "3.00"]), {
    low: "-0.2", high: "12", intensities: [-1, 0, 1, -.5, .25, .25],
  });
  assert.deepEqual(heatScale(["0", "0"]), { low: "0", high: "0", intensities: [0, 0] });
  assert.deepEqual(heatScale(["8", "4"]), { low: "0", high: "8", intensities: [1, .5] });
  assert.deepEqual(heatScale(["-4", "-1"]), { low: "-4", high: "0", intensities: [-1, -.25] });
});

test("invalid numeric coordinates, weights and colors never propagate nonfinite positions", () => {
  for (const input of ["", "0.", "-.2", "Infinity", "NaN", "0xff", "1e-3", "1".repeat(4097)]) {
    assert.equal(coordinateScale([input]), null);
    assert.equal(worldCoordinates(input, "0"), null);
    assert.equal(worldCoordinates("0", input), null);
    assert.equal(bubbleRadii([input], 19), null);
    assert.equal(heatScale([input]), null);
  }
});
