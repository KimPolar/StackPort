import { decimal, decimals, linearScale, pieFractions, validValue } from "./biChartGeometry";

function percent(value: bigint, base: bigint) {
  if (!base) return "—";
  const tenths = (value * 1000n + base / 2n) / base;
  if (!tenths && value) return "<0.1%";
  if (tenths === 1000n && value !== base) return value < base ? ">99.9%" : ">100%";
  return decimal(tenths, 1) + "%";
}

// The running total uses the displayed groups, not the whole-dataset rollup.
// Their totals can differ for averages, distinct counts and limited charts.
export function waterfallSteps(raw: readonly string[]) {
  if (!raw.length || !raw.every(validValue)) return null;
  const { values, places } = decimals(raw);
  let running = 0n;
  const totals = values.map(value => decimal(running += value, places));
  const axis = linearScale(totals);
  if (!axis) return null;
  return { totals, axis };
}

export function paretoSteps(raw: readonly string[]) {
  const parts = pieFractions(raw);
  if (!parts) return null;
  const { values } = decimals(raw);
  const sum = values.reduce((a, b) => a + b);
  let cumulative = 0n;
  return parts.map(({ end }, i) => ({ position: end, percent: percent(cumulative += values[i], sum) }));
}

// Width refers to the largest stage. Conversion is relative to the first
// stage, even for a nonmonotonic series or a series starting with zero.
export function funnelStages(raw: readonly string[]) {
  const axis = linearScale(raw);
  if (!axis || axis.zero !== 0) return null;
  const largest = Math.max(...axis.positions);
  if (!largest) return null;
  const { values } = decimals(raw);
  return axis.positions.map((position, i) => ({
    width: position / largest,
    percent: percent(values[i], values[0]),
  }));
}

type Rect = { x: number; y: number; width: number; height: number };

// Recursively divide the long edge near half the total weight. Retain
// display order and give zero values a legend entry but no area.
export function treemapLayout(raw: readonly string[], bounds: Rect) {
  const parts = pieFractions(raw);
  if (!parts) return null;
  const cells = parts.map(({ percent }) => ({ x: bounds.x, y: bounds.y, width: 0, height: 0, percent }));
  const partition = (indices: number[], box: Rect) => {
    const first = indices[0];
    if (indices.length === 1) {
      Object.assign(cells[first], box);
      return;
    }
    const start = parts[first].start;
    const range = parts[indices.at(-1)!].end - start;
    const ratio = (n: number) => (parts[indices[n - 1]].end - start) / range;
    let split = 1;
    while (split + 1 < indices.length && Math.abs(ratio(split + 1) - .5) < Math.abs(ratio(split) - .5)) split++;
    const { x, y, width, height } = box;
    if (width >= height) {
      const left = width * ratio(split);
      partition(indices.slice(0, split), { x, y, width: left, height });
      partition(indices.slice(split), { x: x + left, y, width: width - left, height });
    } else {
      const top = height * ratio(split);
      partition(indices.slice(0, split), { x, y, width, height: top });
      partition(indices.slice(split), { x, y: y + top, width, height: height - top });
    }
  };
  partition(parts.flatMap((part, i) => part.start === part.end ? [] : [i]), bounds);
  return cells;
}

export function radarAxes(raw: readonly string[]) {
  if (raw.length < 3) return null;
  const scale = linearScale(raw);
  if (!scale || scale.zero !== 0) return null;
  const axes = scale.positions.map((position, i) => {
    const angle = i * Math.PI * 2 / raw.length;
    return { dx: Math.sin(angle), dy: -Math.cos(angle), position };
  });
  return { axes, ticks: scale.ticks };
}
