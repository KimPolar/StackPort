import { category, datasetRowLimit, type DataSet, type Grouping } from "./biAggregate";
import { sqliteStatCell, type StatCell } from "./gridStatistics";
import type { ExportSource } from "./ResultExportDialog";
import type { QueryPage } from "./sqlResults";
import type { DashboardRun, DashboardSelection } from "./biStorage";

type SourceInfo = {
  title: string; columns: string[]; count: number;
  offset?: number; selected?: ReadonlySet<number>; masked?: readonly number[];
};
type GridSource = SourceInfo & {
  read: (row: number, column: number) => StatCell;
  sqlite?: { profileId: string; query: ExportSource; schema: string[]; projection: number[] };
  linked?: undefined;
};
export type BiSource = GridSource | SourceInfo & {
  sqlite?: undefined;
  linked: { request: DashboardRun; initial: DashboardSelection; masks: string[] };
};
export type BiScope = "page" | "selected" | "dataset";
export type BiSnapshot = DataSet & {
  rowNumbers: number[]; scope: BiScope; captured: number; omitted: number; missing: number;
};
export type FilterControl = { column: number; mode: "value" | "number" | "date"; name: string };
export type Parameter = {
  column: number; axis?: number; values: { key: string; label: string }[];
  range?: { kind: "number" | "date"; lower: string; upper: string };
  accepts?: (row: StatCell[], filter: Parameter) => boolean;
};

export function projectedSource(source: BiSource, page: QueryPage): GridSource {
  const live = source.sqlite ?? (source.linked && { schema: source.columns, projection: source.columns.map((_, i) => i) });
  if (!live || page.has_more || page.page !== 0) throw new Error("전체 결과를 받지 못했습니다.");
  if (page.columns.length !== live.schema.length || live.schema.some((name, i) => name !== page.columns[i])
    || live.projection.length !== source.columns.length || page.rows.some(row => row.length !== page.columns.length)
    || live.projection.some((index, i) => page.columns[index] !== source.columns[i])) {
    throw new Error("조회 열이 달라졌습니다. 그리드에서 다시 조회한 뒤 대시보드를 여세요.");
  }
  const masked = new Set(page.masked_columns);
  return {
    ...source, linked: undefined, count: page.rows.length, offset: 0, selected: undefined,
    masked: live.projection.flatMap((original, i) => masked.has(original) || source.masked?.includes(i) ? [i] : []),
    read: (row, col) => sqliteStatCell(page.rows[row][live.projection[col]]),
  };
}

export function snapshot(source: GridSource, scope: BiScope, protectedNames: readonly string[]): BiSnapshot {
  if (source.count > datasetRowLimit || source.columns.length > 128) {
    throw new Error("조회 범위를 10,000행, 128열 이내로 줄이세요.");
  }
  const names = new Set(protectedNames.map(name => name.trim().toLowerCase()));
  const visible = source.columns.flatMap((name, i) => {
    const key = name.trim().toLowerCase();
    return names.has(key) || names.has(key.replace(/:\d+$/, "").trimEnd()) || source.masked?.includes(i) ? [] : [i];
  });
  if (!visible.length) throw new Error("마스킹되지 않은 열이 없습니다.");
  const rows: StatCell[][] = [];
  const rowNumbers: number[] = [];
  let missing = 0;
  for (let row = 0; row < source.count; row++) {
    if (scope === "selected" && !source.selected?.has(row)) continue;
    rowNumbers.push((source.offset ?? 0) + row + 1);
    rows.push(visible.map(column => {
      const cell = source.read(row, column);
      if (cell.kind === "unavailable" || cell.kind === "binary" || (cell.kind !== "null" && cell.value === undefined)) {
        missing++;
        return { kind: "unavailable" };
      }
      return cell;
    }));
  }
  return { scope, rows, rowNumbers, captured: Date.now(), missing,
    columns: visible.map(i => source.columns[i]), omitted: source.columns.length - visible.length };
}

export function columnName(data: DataSet, i: number) {
  const label = data.columns[i];
  return !label ? "열 " + (i + 1) : data.columns.indexOf(label) === data.columns.lastIndexOf(label)
    ? label : label + " (" + (i + 1) + "열)";
}

export function inferGrouping(data: DataSet, alternative: boolean): Grouping {
  const fields = data.columns.map((_, i) => i);
  const numeric = fields.filter(i => data.rows.some(row => row[i].kind === "number"));
  const categories = fields.filter(i => data.rows.some(row => row[i].kind === "text" || row[i].kind === "other"));
  const dimension = categories[Number(alternative)] ?? categories[0] ?? (fields.length > 1 ? 0 : null);
  const measures = numeric.filter(i => i !== dimension);
  const measure = measures.at(-1 - Number(alternative)) ?? null;
  return { dimension, measure, rollup: measure === null ? "count" : "sum", sort: "desc", limit: 8 };
}

export function filterKey({ column, axis }: Parameter) {
  return JSON.stringify([column, axis]);
}

export function filterIndices(data: DataSet, filters: readonly Parameter[]) {
  const tests = filters.map(filter => {
    if (filter.accepts) return (row: StatCell[]) => filter.accepts!(row, filter);
    const keys = new Set(filter.values.map(value => value.key));
    return (row: StatCell[]) => keys.has(category(row[filter.column])?.key ?? "");
  });
  const indices: number[] = [];
  data.rows.forEach((row, index) => {
    if (tests.every(accepts => accepts(row))) indices.push(index);
  });
  return indices;
}

export function optionsFor(data: DataSet, column: number, search: string, selected: string | null = null) {
  const values = new Map<string, string>();
  const term = search.trim().toLowerCase();
  let limited = false;
  for (const row of data.rows) {
    const item = category(row[column]);
    if (!item || (term && !item.label.toLowerCase().includes(term)) || values.has(item.key)) continue;
    if (values.size < 200) {
      values.set(item.key, item.label);
      continue;
    }
    limited = true;
    if (selected === null || values.has(selected)) break;
    // A filter selected via search can fall outside the first page when
    // reopened or refreshed. Retain it only if the value still exists.
    if (item.key === selected) {
      values.delete([...values.keys()][199]);
      values.set(item.key, item.label);
      break;
    }
  }
  return { limited, options: [...values].map(([key, label]) => ({ key, label })) };
}
