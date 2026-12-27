import { aggregate, type AggregateResult, type DataSet, type Grouping, type Point } from "./biAggregate";
import { validValue } from "./biChartGeometry";
import { canonicalNumber, parseDecimal } from "./gridStatistics";

function decimal(digits: bigint, scale: number) {
  return canonicalNumber({ digits, scale });
}

// Only rows accepted by the numeric aggregate reach this step. Preserve their
// source order for drill-down even when calculating ordered statistics.
function numbers(data: DataSet, rows: readonly number[], column: number) {
  const cells = rows.map(index => parseDecimal(data.rows[index][column].value!)!);
  const scale = cells.reduce((n, item) => Math.max(n, item.scale), 0);
  const values = cells.map(item => item.digits * 10n ** BigInt(scale - item.scale));
  return { values, scale };
}

function boxSummary(data: DataSet, rows: readonly number[], column: number): NonNullable<Point["box"]> {
  const { values, scale } = numbers(data, rows, column);
  values.sort((a, b) => a < b ? -1 : a > b ? 1 : 0);
  // As in grid statistics, interpolate at (n - 1) * p. Work in quarter
  // units for quantiles and eighths for the 1.5 IQR Tukey fences.
  function quarter(q: number) {
    const index = q * (values.length - 1);
    const lower = Math.floor(index / 4), weight = BigInt(index % 4);
    return 4n * values[lower] + (weight ? (values[lower + 1] - values[lower]) * weight : 0n);
  }
  const q1 = quarter(1), median = quarter(2), q3 = quarter(3);
  const margin = 3n * (q3 - q1);
  let low = 0, high = values.length - 1;
  while (values[low] * 8n < 2n * q1 - margin) low++;
  while (values[high] * 8n > 2n * q3 + margin) high--;
  const outliers = values.slice(0, low).concat(values.slice(high + 1));
  const format = (value: bigint) => decimal(value, scale);
  return {
    min: format(values[0]), max: format(values[values.length - 1]),
    q1: decimal(q1 * 25n, scale + 2), median: decimal(median * 25n, scale + 2), q3: decimal(q3 * 25n, scale + 2),
    low: format(values[low]), high: format(values[high]), outliers: outliers.length,
    outlierValues: Array.from(new Set(outliers), format),
  };
}

// The supported bin counts divide 1000 except for a possible factor of
// three. Show an exact reduced fraction for a recurring decimal boundary.
function edge(value: bigint, bins: bigint, scale: number) {
  if (value * 1000n % bins === 0n) return decimal(value * 1000n / bins, scale + 3);
  const divisor = bins * 10n ** BigInt(scale);
  let a = value < 0n ? -value : value, b = divisor;
  while (b) [a, b] = [b, a % b];
  return String(value / a) + "/" + String(divisor / a);
}

function boundary(text: string) {
  if (!text || text.length > 8192) return null;
  const ratio = /^(-?\d+)\/([1-9]\d*)$/.exec(text);
  if (ratio) return { numerator: BigInt(ratio[1]), denominator: BigInt(ratio[2]) };
  if (!validValue(text)) return null;
  const places = text.split(".")[1]?.length ?? 0;
  return { numerator: BigInt(text.replace(".", "")), denominator: 10n ** BigInt(places) };
}

// A selection keeps its original bounds if a refresh changes the dataset's
// min or max. Never compare a rounded axis label or a floating point value.
export function binPredicate(label: string): (value: string) => boolean {
  const split = label.indexOf(", ");
  const inclusive = label.endsWith("]");
  if (!label.startsWith("[") || (!inclusive && !label.endsWith(")")) || split < 2) return () => false;
  const left = boundary(label.slice(1, split)), right = boundary(label.slice(split + 2, -1));
  if (!left || !right) return () => false;
  return value => {
    const parsed = parseDecimal(value);
    if (!parsed) return false;
    const digits = parsed.digits * 10n ** BigInt(Math.max(-parsed.scale, 0));
    const base = 10n ** BigInt(Math.max(parsed.scale, 0));
    if (digits * left.denominator < left.numerator * base) return false;
    const diff = digits * right.denominator - right.numerator * base;
    return inclusive ? diff <= 0n : diff < 0n;
  };
}

export function inBin(value: string, label: string) {
  return binPredicate(label)(value);
}

function histogram(data: DataSet, chart: Grouping, indices: readonly number[]): AggregateResult {
  if (!Number.isInteger(chart.limit) || chart.limit < 1 || chart.limit > 12)
    throw new RangeError("히스토그램 구간 수는 1~12개로 설정하세요.");
  const summary = aggregate(data, { ...chart, dimension: null, rollup: "mean" }, indices);
  const rows = summary.groups[0]?.rows ?? [];
  const result = { ...summary, total: String(summary.used), approximate: false };
  if (!rows.length) return result;
  const { values, scale } = numbers(data, rows, chart.measure!);
  const min = values.reduce((a, b) => a < b ? a : b);
  const max = values.reduce((a, b) => a > b ? a : b);
  const span = max - min;
  const count = span ? chart.limit : 1;
  const bins = BigInt(count);
  const edges = Array.from({ length: count + 1 }, (_, i) => edge(min * bins + BigInt(i) * span, bins, scale));
  const groups = Array.from({ length: count }, (_, i): Point => {
    const label = "[" + edges[i] + ", " + edges[i + 1] + (i + 1 === count ? "]" : ")");
    return { key: "bin:" + label, label, value: "0", approximate: false, rows: [] };
  });
  values.forEach((value, i) => {
    const bin = value === max ? count - 1 : Number((value - min) * bins / span);
    groups[bin].rows.push(rows[i]);
  });
  for (const group of groups) group.value = String(group.rows.length);
  return { ...result, totalGroups: count, groups };
}

export function distribution(data: DataSet, chart: Grouping & { kind: string }, indices: readonly number[]): AggregateResult {
  if (chart.kind === "histogram") return histogram(data, chart, indices);
  const result = aggregate(data, { ...chart, rollup: "mean" }, indices);
  for (const point of result.groups) point.box = boxSummary(data, point.rows, chart.measure!);
  return result;
}
