import { canonicalNumber, decimalMean, parseDecimal, type Decimal, type StatCell } from "./gridStatistics";

export type DataSet = { columns: string[]; rows: StatCell[][] };
export type Rollup = "count" | "sum" | "mean" | "min" | "max" | "distinct";
export type Grouping = {
  dimension: number | null; measure: number | null; rollup: Rollup;
  sort: "source" | "label" | "asc" | "desc"; limit: number;
};
type Category = { key: string; label: string; x?: string; y?: string };
export type Point = Category & {
  value: string; rows: number[]; approximate: boolean;
  box?: {
    min: string; q1: string; median: string; q3: string; max: string; low: string; high: string;
    outliers: number; outlierValues?: string[];
  };
};
export type AggregateResult = {
  groups: Point[]; totalGroups: number; skipped: number; used: number; total: string | null; approximate: boolean;
};

const all = { key: "all", label: "전체" };
const labels = new Intl.Collator("ko-KR", { numeric: true });
export const datasetRowLimit = 10_000;

// A filter or drill-down must use the key, never a formatted or clipped label.
export function category(cell: StatCell | undefined): Category | null {
  if (!cell) return null;
  const { kind, value } = cell;
  if (kind === "null") return { key: "null", label: "NULL" };
  if (typeof value !== "string") return null;
  if (kind === "number") {
    const decimal = parseDecimal(value);
    if (!decimal) return null;
    const label = canonicalNumber(decimal);
    return { key: "number:" + label, label };
  }
  if (kind !== "text" && kind !== "other") return null;
  const quote = !value || value !== value.trim() || value.startsWith('"') || /[\p{Cc}\u2028\u2029]/u.test(value)
    || value === "NULL" || value === "(빈 문자열)" || value.endsWith(" · 기타") || !!parseDecimal(value);
  const label = quote ? JSON.stringify(value) : value;
  return { key: kind + ":" + value, label: kind === "other" ? label + " · 기타" : value ? label : "(빈 문자열)" };
}

type Group = Category & Decimal & { rows: number[]; distinct?: Set<string>; rounded: boolean };

function emptyGroup(name: Category): Group {
  return { ...name, digits: 0n, scale: 0, rows: [], rounded: false };
}

function add(group: Group, index: number, rollup: Rollup, value: Decimal | string | null, rounded: boolean) {
  if (value === null) {
    group.digits++;
  } else if (typeof value === "string") {
    group.distinct ??= new Set<string>();
    group.distinct.add(value);
    group.digits = BigInt(group.distinct.size);
  } else {
    if (value.scale > group.scale) {
      group.digits *= 10n ** BigInt(value.scale - group.scale);
      group.scale = value.scale;
    }
    const digits = value.digits * 10n ** BigInt(group.scale - value.scale);
    if (rollup === "sum" || rollup === "mean") {
      group.digits += digits;
      group.rounded ||= rounded;
    } else if (!group.rows.length || (rollup === "min" ? digits < group.digits : digits > group.digits)) {
      group.digits = digits;
      group.rounded = rounded;
    } else if (digits === group.digits) group.rounded ||= rounded;
  }
  group.rows.push(index);
}

function display(group: Group, rollup: Rollup) {
  if (rollup !== "mean") return { value: canonicalNumber(group), approximate: group.rounded };
  const { mean, approximate } = decimalMean(group.digits, group.scale, BigInt(group.rows.length));
  return { value: mean, approximate: approximate || group.rounded };
}

export function aggregate(data: DataSet, config: Grouping, indices?: readonly number[],
  groupBy?: (row: StatCell[]) => Category | null): AggregateResult {
  if (data.rows.length > datasetRowLimit) throw new RangeError("데이터 세트는 최대 10,000행까지 분석할 수 있습니다.");
  const { dimension, measure, rollup, sort, limit } = config;
  const filtered = indices === undefined ? null : new Set(indices);
  const groups = new Map<string, Group>();
  const total = emptyGroup(all);
  let skipped = 0;
  const valid = (column: number | null): column is number =>
    column !== null && Number.isInteger(column) && column >= 0 && column < data.columns.length;
  for (const [index, row] of data.rows.entries()) {
    if (filtered && !filtered.has(index)) continue;
    const name = groupBy ? groupBy(row) : dimension === null ? all : valid(dimension) ? category(row?.[dimension]) : null;
    if (!name) { skipped++; continue; }
    // COUNT(*) does not read a measure. Other rollups require a complete cell.
    let value: Decimal | string | null = null;
    let rounded = false;
    if (rollup !== "count") {
      const cell = valid(measure) ? row?.[measure] : undefined;
      if (!cell || cell.kind === "null") { skipped++; continue; }
      if (rollup === "distinct") value = category(cell)?.key ?? null;
      else if (cell.kind === "number" && typeof cell.value === "string") {
        value = parseDecimal(cell.value);
        rounded = !!cell.rounded;
      }
      if (value === null) { skipped++; continue; }
    }
    const group = groups.get(name.key) ?? emptyGroup(name);
    groups.set(name.key, group);
    add(group, index, rollup, value, rounded);
    add(total, index, rollup, value, rounded);
  }

  let ordered = [...groups.values()];
  if (sort === "label") ordered.sort((a, b) => labels.compare(a.label, b.label));
  if (sort === "asc" || sort === "desc") {
    // Compare exact ratios before rounding for the chart. Equal values keep source order.
    const direction = sort === "asc" ? 1 : -1;
    const ranked = ordered.map(group => ({
      group, scaled: group.digits * 10n ** BigInt(total.scale - group.scale),
      divisor: rollup === "mean" ? BigInt(group.rows.length) : 1n,
    }));
    ranked.sort((a, b) => {
      const delta = a.scaled * b.divisor - b.scaled * a.divisor;
      return delta === 0n ? 0 : delta > 0n ? direction : -direction;
    });
    ordered = ranked.map(item => item.group);
  }
  const used = total.rows.length;
  const summary = used || rollup === "count" || rollup === "distinct" ? display(total, rollup) : null;
  return {
    groups: ordered.slice(0, Math.max(0, limit)).map(group =>
      ({ key: group.key, label: group.label, rows: group.rows, ...display(group, rollup),
        ...(group.x !== undefined && { x: group.x, y: group.y }) })),
    totalGroups: groups.size, skipped, used, total: summary?.value ?? null, approximate: summary?.approximate ?? false,
  };
}
