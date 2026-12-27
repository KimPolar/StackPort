import { aggregate, category, datasetRowLimit, type AggregateResult, type DataSet, type Point } from "./biAggregate";
import type { Parameter } from "./biData";
import { binPredicate, distribution } from "./biDistribution";
import { paired, statistical, type ChartGrouping } from "./biKinds";
import type { StatCell } from "./gridStatistics";

function pair(row: StatCell[], xIndex: number, yIndex: number) {
  const x = category(row[xIndex]), y = category(row[yIndex]);
  if (!x || !y) return null;
  const key = JSON.stringify([x.key, y.key]);
  const label = [x.label, y.label].map(value => value.includes(",") ? JSON.stringify(value) : value);
  return { x: x.label, y: y.label, key, label: "(" + label.join(", ") + ")" };
}

// The values coming from category() are canonical decimals. Compare the
// fractional part separately to reject, e.g., 90.0000000000000001 exactly.
function within(value: string, bound: number) {
  const [whole, fraction] = value.replace(/^-/, "").split(".");
  return Number(whole) < bound || (Number(whole) === bound && !fraction);
}

export function analyze(data: DataSet, chart: ChartGrouping, indices: readonly number[]): AggregateResult {
  const { kind, dimension: x, axis: y } = chart;
  if (statistical(kind)) return distribution(data, chart, indices);
  if (!paired(kind)) return aggregate(data, chart, indices);
  const result = aggregate(data, { ...chart, limit: kind === "heatmap" ? datasetRowLimit : 500 }, indices, row => {
    if (x === null || y === undefined) return null;
    if (kind !== "heatmap" && (row[x]?.kind !== "number" || row[y]?.kind !== "number")) return null;
    const item = pair(row, x, y);
    if (kind === "map" && item && (!within(item.x, 180) || !within(item.y, 90))) return null;
    return item;
  });
  if (kind === "heatmap") {
    // Clip by axis, not by a flattened list of cells. Once an axis label
    // is admitted, every observed intersection on the chosen grid is shown.
    const xs = new Set<string>(), ys = new Set<string>();
    result.groups = result.groups.filter(({ x, y }) => {
      if ((!xs.has(x!) && xs.size >= chart.limit) || (!ys.has(y!) && ys.size >= chart.limit)) return false;
      xs.add(x!); ys.add(y!);
      return true;
    });
  }
  return result;
}

export function chartFilter(chart: ChartGrouping, points: readonly Point[]): Parameter | null {
  const values = points.map(({ key, label }) => ({ key, label }));
  if (!values.length) return null;
  if (chart.kind === "histogram") {
    const column = chart.measure;
    if (column === null) return null;
    const intervals = values.map(({ label }) => binPredicate(label));
    return { column, values, accepts(row, filter) {
      const cell = row[filter.column];
      return cell?.kind === "number" && typeof cell.value === "string" && intervals.some(test => test(cell.value!));
    } };
  }
  const { dimension: column, axis } = chart;
  if (column === null) return null;
  if (axis === undefined) return { column, values };
  const keys = new Set(values.map(item => item.key));
  return { column, axis, values, accepts: (row, filter) => keys.has(pair(row, filter.column, filter.axis!)?.key ?? "") };
}
