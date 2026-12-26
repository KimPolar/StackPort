import { strict as assert } from "node:assert";
import { test } from "node:test";
import { columnPairs, pageStatistics, sqliteStatCell } from "../src/gridStatistics.ts";

const numeric = (...values) => values.map(value => ({ kind: "number", value }));
const text = (...values) => values.map(value => ({ kind: "text", value }));
const nil = { kind: "null" };

test("column relationships count typed pairs, canonical decimals and missing rows", () => {
  const [a, b, one] = text("a", "b", "1");
  const [n, alias, large, next] = numeric("1", "+1.0e0", "9007199254740992", "9007199254740993");
  assert.deepEqual(columnPairs([[n, a], [alias, a], [one, b], [nil, b], [n, { kind: "unavailable" }]]),
    { used: 3, skipped: 2, distinct: 2, severalSources: 0, severalTargets: 0 });
  assert.deepEqual(columnPairs([[large, a], [next, b], [next, a], [next, b]]),
    { used: 4, skipped: 0, distinct: 3, severalSources: 1, severalTargets: 1 });
  assert.equal(columnPairs([[{ kind: "binary" }, a], [nil, nil]]).used, 0);
});

test("grid metrics preserve signed precision and use only numeric cells", () => {
  const report = pageStatistics([
    ...numeric("9007199254740993", "9007199254740992", "1.25", "125e-2", "-.5"),
    ...text("1.25", "", " ", "NULL"), nil, nil,
  ]);
  assert.equal(report.rows, 11);
  assert.equal(report.nulls, 2);
  assert.equal(report.empty, 1);
  assert.equal(report.whitespace, 1);
  assert.equal(report.distinct, 8);
  assert.equal(report.repeated, 1);
  assert.equal(report.numeric, 5);
  assert.equal(report.sum, "18014398509481987");
  assert.equal(report.mean, "3602879701896397.4");
  assert.equal(report.approximate, false);
  assert.equal(report.min, "-0.5");
  assert.equal(report.max, "9007199254740993");
  assert.deepEqual(report.frequencies[0], { label: "1.25", count: 2 });
  assert.ok(report.frequencies.some(item => item.label === '"1.25"'));
  assert.ok(report.patterns.some(item => item.label === "숫자 형식"));
});

test("grid histogram uses half-open bins, closes the final edge and preserves tiny deltas", () => {
  const report = pageStatistics(numeric("-4", "-3", "-2", "-1", "0", "1", "2", "3", "4"));
  assert.deepEqual(report.bins.map(bin => bin.count), [1, 1, 1, 1, 1, 1, 1, 2]);
  assert.equal(report.bins[0].label, "-4 이상 -3 미만");
  assert.equal(report.bins[7].label, "3 이상 4 이하");
  assert.equal(report.outliers, 0);
  const near = pageStatistics(numeric("9007199254740993.00001", "9007199254740993.00002"));
  assert.equal(near.bins[0].count, 1);
  assert.equal(near.bins[7].count, 1);
  assert.equal(near.mean, "9007199254740993.000015");
  assert.equal(near.outliers, null);
  assert.equal(pageStatistics(numeric("1","2","1","1","1","99")).outliers, 1);
  assert.deepEqual(pageStatistics(numeric("-0", "+.0", "0e3")).bins, [{ label: "0", count: 3 }]);
});

test("unknown previews and BLOB byte counts cannot be deduplicated as data", () => {
  const sqlite = [
    { kind: "blob", display: "[BLOB · 2 bytes]" }, { kind: "text", display: "abc", truncated: true },
    { kind: "text", display: "�", lossy_text: true }, { kind: "null", display: "NULL" },
    { kind: "text", display: "0" }, { kind: "integer", display: "0" }, { kind: "real", display: "0.0" },
  ].map(sqliteStatCell);
  const report = pageStatistics([...sqlite, ...numeric("1e9999", "NaN", "0x10", ".", "1e", "1".repeat(1025))]);
  assert.equal(report.excluded, 9);
  assert.equal(report.nulls, 1);
  assert.equal(report.distinct, 2);
  assert.equal(report.numeric, 2);
  assert.equal(report.sum, "0");
  assert.equal(report.repeated, 1);
  assert.deepEqual(report.frequencies, [{ label: "0", count: 2 }, { label: '"0"', count: 1 }]);
});

test("undefined aggregates, rounded means, bounded frequency previews and typed groups", () => {
  for (const cells of [[], [nil, nil], [...text("   ", "")]]) {
    const result = pageStatistics(cells);
    assert.deepEqual([result.max, result.min, result.mean, result.sum], [null, null, null, null]);
    assert.deepEqual(result.bins, []);
  }
  const result = pageStatistics(numeric("-1", "-1", "0"));
  assert.equal(result.mean, "-0.66666667");
  assert.equal(result.approximate, true);
  const prefix = "a".repeat(100);
  const words = pageStatistics([...text(prefix, prefix + "b", "z", "z", "a", "b", "c", "d", "e"), { kind: "binary", value: "ab" }]);
  assert.equal(words.distinct, 9);
  assert.equal(words.frequencies.length, 8);
  assert.equal(words.frequencies[0].label, '"z"');
  assert.ok(words.frequencies.every(item => item.label.length < 100));
});
