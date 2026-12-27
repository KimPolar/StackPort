import type { Cell } from "./sqlResults";

export type StatCell = {
  kind: "null" | "number" | "text" | "binary" | "other" | "unavailable";
  value?: string;
  rounded?: true;
};
export type Bucket = { label: string; count: number };
export type ColumnStatistics = {
  rows: number; nulls: number; empty: number; distinct: number; numeric: number;
  sum: string | null; mean: string | null; min: string | null; max: string | null;
  bins: Bucket[]; frequencies: Bucket[]; approximate: boolean;
};
export type PageStatistics = ColumnStatistics & {
  excluded: number; whitespace: number; repeated: number; outliers: number | null;
  patterns: Bucket[]; types: Bucket[];
};

export function sqliteStatCell(cell: Cell): StatCell {
  if (cell.kind === "null") return { kind: "null" };
  if (cell.truncated || cell.lossy_text) return { kind: "unavailable" };
  if (cell.kind === "blob") return { kind: "binary" }; // SQLite shows only the byte count.
  if (cell.kind === "integer" || cell.kind === "real") return { kind: "number", value: cell.display };
  return { kind: "text", value: cell.display };
}

export type Decimal = { digits: bigint; scale: number };

// Bound expansion before building powers of ten. Floating point conversion
// would merge adjacent BIGINTs and change the bins for high-precision values.
export function parseDecimal(raw: string): Decimal | null {
  if (raw.length > 1024) return null;
  const match = /^([+-]?)(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d{1,4}))?$/.exec(raw);
  if (!match) return null;
  const [, sign, units, fraction = "", power = "0"] = match;
  if ((!units && !fraction) || Math.abs(Number(power)) > 1024) return null;
  return { digits: BigInt(sign + units + fraction), scale: fraction.length - Number(power) };
}

function format(digits: bigint, scale: number) {
  if (!digits) return "0";
  const sign = digits < 0n ? "-" : "";
  const value = (digits < 0n ? -digits : digits).toString().padStart(scale + 1, "0");
  if (!scale) return sign + value;
  const fraction = value.slice(-scale).replace(/0+$/, "");
  return sign + value.slice(0, -scale) + (fraction ? "." + fraction : "");
}

export function canonicalNumber({ digits, scale }: Decimal) {
  return scale < 0 ? format(digits * 10n ** BigInt(-scale), 0) : format(digits, scale);
}

// Keep eight places beyond the source precision and round ties away from zero.
export function decimalMean(sum: bigint, scale: number, count: bigint) {
  const magnitude = (sum < 0n ? -sum : sum) * 100000000n;
  const mean = ((magnitude + count / 2n) / count) * (sum < 0n ? -1n : 1n);
  return { mean: format(mean, scale + 8), approximate: magnitude % count !== 0n };
}

function comparable({ kind, value }: StatCell) {
  if (kind === "null" || kind === "unavailable" || value === undefined) return null;
  if (kind !== "number") return kind + ":" + value;
  const parsed = parseDecimal(value);
  return parsed ? "number:" + canonicalNumber(parsed) : null;
}

// Describe observed pairs only. Repeated identical pairs do not imply a
// one-to-many mapping, and missing cells do not form a group.
export function columnPairs(pairs: Iterable<[StatCell, StatCell]>) {
  const forward = new Map<string, Set<string>>();
  const reverse = new Map<string, Set<string>>();
  let used = 0, skipped = 0, distinct = 0;
  for (const [source, target] of pairs) {
    const a = comparable(source), b = comparable(target);
    if (a === null || b === null) { skipped++; continue; }
    used++;
    const targets = forward.get(a) ?? new Set<string>();
    if (targets.has(b)) continue;
    distinct++;
    targets.add(b);
    forward.set(a, targets);
    const sources = reverse.get(b) ?? new Set<string>();
    sources.add(a);
    reverse.set(b, sources);
  }
  const multiple = (groups: Map<string, Set<string>>) => [...groups.values()].filter(group => group.size > 1).length;
  return { used, skipped, distinct, severalTargets: multiple(forward), severalSources: multiple(reverse) };
}

function histogram(values: bigint[], scale: number): Bucket[] {
  if (!values.length) return [];
  const start = values[0], end = values[values.length - 1];
  if (end === start) return [{ label: format(start, scale), count: values.length }];
  const span = end - start;
  // Eight equal widths are exact with three additional decimal places.
  const edge = (i: number) => format(start * 1000n + BigInt(i) * span * 125n, scale + 3);
  const bins = Array.from({ length: 8 }, (_, i) => ({
    label: edge(i) + " 이상 " + edge(i + 1) + (i === 7 ? " 이하" : " 미만"), count: 0,
  }));
  for (const value of values) bins[value === end ? 7 : Number((value - start) * 8n / span)].count++;
  return bins;
}

// Quartiles are linearly interpolated at p * (n - 1). Keep the quartiles
// scaled by four and the 1.5 IQR fences scaled by eight.
function countOutliers(values: bigint[]) {
  if (values.length < 4) return null;
  const quartile = (q: number) => {
    const index = q * (values.length - 1);
    const i = Math.floor(index / 4), remainder = BigInt(index % 4);
    return values[i] * (4n - remainder) + values[i + 1] * remainder;
  };
  const first = quartile(1), third = quartile(3);
  const margin = 3n * (third - first);
  return values.filter(value => value * 8n < 2n * first - margin || value * 8n > 2n * third + margin).length;
}

function numericStats(numbers: Decimal[]) {
  if (!numbers.length) return { sum: null, mean: null, min: null, max: null, approximate: false, bins: [], outliers: null };
  const scale = numbers.reduce((max, item) => Math.max(item.scale, max), 0);
  const values = numbers.map(({ digits, scale: places }) => digits * 10n ** BigInt(scale - places))
    .sort((a, b) => a < b ? -1 : a > b ? 1 : 0);
  const sum = values.reduce((total, value) => total + value, 0n);
  return {
    sum: format(sum, scale), ...decimalMean(sum, scale, BigInt(values.length)),
    min: format(values[0], scale), max: format(values[values.length - 1], scale),
    bins: histogram(values, scale), outliers: countOutliers(values),
  };
}

function add(groups: Map<string, Bucket>, key: string, label = key) {
  const previous = groups.get(key);
  if (previous) previous.count++;
  else groups.set(key, { label, count: 1 });
}
function top(groups: Map<string, Bucket>) {
  return Array.from(groups.values()).sort((a, b) => b.count - a.count).slice(0, 8);
}

function pattern(value: string) {
  if (!value) return "빈 문자열";
  if (!value.trim()) return "공백만 있음";
  if (/^\d{4}-\d{2}-\d{2}(?:[ T]\d{2}:\d{2}.*)?$/.test(value)) return "날짜 형식";
  if (parseDecimal(value)) return "숫자 형식";
  if (/^[\p{L}\s]+$/u.test(value)) return "문자와 공백";
  if (/^[\p{L}\d]+$/u.test(value)) return "문자와 숫자";
  return "기타 문자열";
}

const kinds = { number: "숫자", text: "텍스트", binary: "바이너리", other: "기타", null: "NULL", unavailable: "원본 미확인" };

export function pageStatistics(cells: Iterable<StatCell>): PageStatistics {
  const groups = new Map<string, Bucket>(), types = new Map<string, Bucket>(), patterns = new Map<string, Bucket>();
  const numbers: Decimal[] = [];
  let rows = 0, nulls = 0, empty = 0, whitespace = 0, excluded = 0;
  for (const { kind, value } of cells) {
    rows++;
    add(types, kinds[kind]);
    if (kind === "null") { nulls++; continue; }
    if (value === undefined || kind === "unavailable") { excluded++; continue; }
    if (kind === "number") {
      const decimal = parseDecimal(value);
      if (!decimal) { excluded++; continue; }
      numbers.push(decimal);
      const canonical = canonicalNumber(decimal);
      add(groups, "number:" + canonical, canonical);
      continue;
    }
    const preview = value.length > 72 ? value.slice(0, 72) + "…" : value;
    let label = preview;
    if (kind === "text") {
      if (!value) empty++;
      else if (!value.trim()) whitespace++;
      add(patterns, pattern(value));
      label = value ? JSON.stringify(preview) : "(빈 문자열)";
    } else if (kind === "binary") label = "HEX " + preview;
    add(groups, kind + ":" + value, label);
  }
  return {
    rows, nulls, empty, whitespace, excluded, distinct: groups.size, numeric: numbers.length,
    repeated: rows - nulls - excluded - groups.size, frequencies: top(groups),
    types: top(types), patterns: top(patterns), ...numericStats(numbers),
  };
}
