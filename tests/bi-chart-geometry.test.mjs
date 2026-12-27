import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { linearScale, pieFractions, pieLabels, shortNumber } from "../src/biChartGeometry.ts";

// Node strips plain TS but cannot import a TSX component without a JSX transform.
const moduleUrl = new URL("../src/BiChart.tsx", import.meta.url);
const hooks = registerHooks({
  resolve(name, context, next) {
    if (/^\.\/Bi\w+Charts$/.test(name)) return next(name + ".tsx", context);
    return next(/^\.\/(bi\w+|gridStatistics)$/.test(name) ? name + ".ts" : name, context);
  },
  load(url, context, next) {
    if (!url.endsWith(".tsx")) return next(url, context);
    const { outputText } = ts.transpileModule(readFileSync(new URL(url), "utf8"), {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, jsx: ts.JsxEmit.ReactJSX },
      fileName: "BiChart.tsx",
    });
    return { format: "module", shortCircuit: true, source: outputText };
  },
});
const { BiChart } = await import(moduleUrl.href);
hooks.deregister();

test("plot axes include zero, bracket signed decimals and do not invent fractional counts", () => {
  const mixed = linearScale(["-1.5", "0", "0.5"]);
  assert.deepEqual(mixed.ticks.map(tick => tick.value), ["-1.5", "-1", "-0.5", "0", "0.5"]);
  assert.deepEqual(mixed.positions, [0, .75, 1]);
  assert.equal(mixed.zero, .75);
  for (const inputs of [["0", "0"], ["1"], ["2", "2"], ["-2", "-4"], ["-51", "32", "33"]]) {
    const scale = linearScale(inputs);
    assert.ok(scale.ticks.every(tick => Number.isInteger(Number(tick.value))));
    assert.equal(scale.ticks[0].position, 0);
    assert.equal(scale.ticks.at(-1).position, 1);
    assert.equal(scale.ticks.find(tick => tick.value === "0").position, scale.zero);
    scale.positions.forEach((position, i) => {
      assert.ok(position >= 0 && position <= 1);
      assert.equal(Math.sign(position - scale.zero), Math.sign(Number(inputs[i])));
    });
  }
});

test("very large or very small decimals retain relative size and invalid or indistinguishable coordinates are rejected", () => {
  for (const suffix of ["0".repeat(400), ""]) {
    const prefix = suffix ? "" : "0." + "0".repeat(400);
    const raw = [prefix + "1" + suffix, prefix + "2" + suffix];
    assert.deepEqual(linearScale(raw).positions, [.5, 1]);
    assert.equal(pieFractions(raw)[0].percent, "33.3%");
  }
  assert.equal(linearScale(["9007199254740992", "9007199254740993"]), null);
  assert.equal(linearScale(["1", "0.00000000000000001"]), null);
  for (const bad of ["", "NaN", "Infinity", "1.", "0xff", "1e8000", "9".repeat(4097)]) {
    assert.equal(linearScale([bad]), null);
    assert.equal(pieFractions([bad]), null);
  }
  assert.equal(shortNumber("0.00000000001234"), "1.234e-11");
  assert.equal(shortNumber("-99999999999"), "≈-1e11");
});

test("a circle covers one full turn, preserving zero entries and distinguishing a rounded percentage", () => {
  assert.deepEqual(pieFractions(["0", "1"]), [
    { start: 0, end: 0, percent: "0%" }, { start: 0, end: 1, percent: "100%" },
  ]);
  const fractions = pieFractions(["0.00001", "1"]);
  assert.equal(fractions[0].end, fractions[1].start);
  assert.deepEqual(fractions.map(slice => slice.percent), ["<0.1%", ">99.9%"]);
  assert.equal(pieFractions(["0", "0"]), null);
  assert.equal(pieFractions(["1", "-2"]), null);
  assert.equal(pieFractions(["1", "0.0000000000000001"]), null);
});

function chart(kind, numbers, options = {}) {
  return renderToStaticMarkup(createElement(BiChart, {
    kind, title: "매출", labels: true, unit: "원", color: "#168161", dark: false, total: "160",
    selected: new Set(["0"]), onSelect() {},
    points: numbers.map((value, i) => ({ key: String(i), value, rows: [i], approximate: false, label: "서울 " + i })),
    ...options,
  }));
}

test("every renderer is standalone SVG with accessible mark selection, including a single full slice", () => {
  for (const kind of ["bar", "horizontal", "area", "line", "lollipop", "pie", "donut", "kpi",
    "treemap", "radar", "table", "waterfall", "funnel", "pareto"]) {
    const html = chart(kind, ["127", "33", "12"]);
    assert.match(html, /^<svg xmlns="http:\/\/www.w3.org\/2000\/svg"/);
    assert.match(html, /viewBox="0 0 560 280"/);
    assert.match(html, /aria-pressed="true" aria-label="서울 0 · 127 원/);
    assert.match(html, /aria-pressed="false" aria-label="서울 1 · 33 원/);
    assert.equal(html.match(/role="button"/g).length, 3);
    assert.doesNotMatch(html, /NaN|Infinity|foreignObject|data-chart-error/);
  }
  for (const kind of ["pie", "donut"]) {
    assert.match(chart(kind, ["0", "1"]), /<circle cx="132" cy="140"/);
    assert.match(chart(kind, ["-1", "2"]), /data-chart-error="true"/);
  }
  assert.match(chart("bar", []), /data-chart-error="true"/);
  assert.match(chart("kpi", ["1"], { total: null }), /data-chart-error="true"/);
});

test("pies keep reachable direct labels for zero or crowded groups without a side legend", () => {
  for (const numbers of [["5"], ["0", "2", "0"], Array(12).fill("1"),
    ["100000000", ...Array(11).fill("1")], [...Array(11).fill("0"), "100"]]) {
    const tags = pieLabels(pieFractions(numbers));
    for (const side of [true, false]) {
      const group = tags.filter(tag => tag.right === side).sort((a, b) => a.row - b.row);
      group.forEach(({ row, compact }, i) => {
        assert.ok(row >= 36 && row <= 254);
        if (i) assert.ok(row - group[i - 1].row >= (compact ? 19 : 36) - 1e-8);
      });
    }
    for (const kind of ["pie", "donut", "treemap"]) {
      for (const legend of [undefined, "left", "hidden"]) {
        const svg = chart(kind, numbers, { legend, tooltip: "rows" });
        assert.equal(svg.match(/role="button"/g).length, numbers.length);
        assert.equal(svg.match(/집계 행 1개/g).length, numbers.length);
        assert.equal(svg.match(/data-legend=/g)?.length ?? 0, legend === "hidden" ? 0 : numbers.length);
        assert.doesNotMatch(svg, /NaN|Infinity|foreignObject|data-chart-error/);
      }
    }
  }
});

test("removing grid lines and tips retains zero, tick text, point names and keyboard actions", () => {
  for (const kind of ["bar", "horizontal", "lollipop", "area", "line"]) {
    const options = { grid: false, tooltip: "off" };
    const numbers = ["-8", "0", "10"];
    const on = chart(kind, numbers);
    const off = chart(kind, numbers, options);
    assert.match(on, /data-grid=/);
    assert.doesNotMatch(off, /data-grid=|data-tip=/);
    assert.match(off, /stroke="#81988e"/);
    assert.deepEqual(off.match(/aria-label="[^"]*"/g), on.match(/aria-label="[^"]*"/g));
    assert.deepEqual(off.match(/<text .*?<\/text>/g), on.match(/<text .*?<\/text>/g));
    assert.equal(off.match(/tabindex="0"/g).length, 3);
  }
});

test("range does not scale invisible quartiles that would overlap an endpoint", () => {
  const points = [{ key: "0", label: "long tail", rows: [0, 1, 2], value: "333333333333333.666667", approximate: true,
    box: { min: "0", max: "1000000000000000", low: "0", q1: "0.5", median: "1",
      q3: "500000000000000.5", high: "1000000000000000", outliers: 0 } }];
  assert.doesNotMatch(chart("range", [], { points }), /NaN|data-chart-error/);
  assert.match(chart("box", [], { points }), /data-chart-error/);
});

test("database text stays inert, labels retain precision, and unsafe color syntax is not rendered", () => {
  const html = chart("bar", [], {
    title: "<script>\u0000", color: "url(https://example.invalid/color)",
    points: [{ key: "private-key", label: "길게 작성한 이름 ".repeat(50) + "<img>", value: "9007199254740993", approximate: true }],
  });
  assert.doesNotMatch(html, /<script|<img|private-key|example\.invalid|\u0000/);
  assert.match(html, /&lt;img&gt; · ≈9007199254740993 원/);
  assert.match(html, /…/);
});
