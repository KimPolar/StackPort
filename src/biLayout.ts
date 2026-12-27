import type { ChartSpec } from "./BiInspector";
import { validGrouping } from "./biKinds";
import { checkChartTypes, checkFieldNames, mapFields, numericField, type CalculatedField } from "./biFields";
import type { FilterControl } from "./biData";

type SavedChart = Omit<ChartSpec, "id">;
export type BiLayout = {
  columns: string[]; charts: SavedChart[]; filter_columns: number[]; fields?: CalculatedField[]; controls?: FilterControl[];
};

const invalid = "대시보드 설정을 확인하세요.";
const ambiguous = "같은 이름의 열이 여러 개 있습니다. 사용한 열에 서로 다른 별칭을 지정하세요.";

// SQL expressions and even literals can be column labels. Persist only a
// digest of the exact label, independent of its current position.
async function fingerprint(name: string) {
  const encoded = new TextEncoder().encode(JSON.stringify(["stackport.bi.column.v1", name]));
  const result = await crypto.subtle.digest("SHA-256", encoded);
  return Array.from(new Uint8Array(result), byte => byte.toString(16).padStart(2, "0")).join("");
}

function checkColumns(columns: readonly string[]) {
  if (!Array.isArray(columns) || !columns.length || columns.length > 128 || columns.some(name => typeof name !== "string"))
    throw new Error("대시보드에는 1개에서 128개까지 열이 필요합니다.");
}

function remap(charts: readonly SavedChart[], filterColumns: readonly number[], count: number, resolve: (index: number) => number) {
  if (!Array.isArray(charts) || !charts.length || charts.length > 6 || !Array.isArray(filterColumns)
    || filterColumns.length > count || new Set(filterColumns).size !== filterColumns.length) throw new Error(invalid);
  function column(index: number) {
    if (!Number.isInteger(index) || index < 0 || index >= count) throw new Error(invalid);
    return resolve(index);
  }
  // Explicit fields only. Runtime ids, generated titles and selected values
  // belong to the open dashboard, never to the saved chart definition.
  const settings = charts.map(chart => {
    if (!chart) throw new Error(invalid);
    const { title, kind, unit, color, labels, dimension, axis, measure, rollup, sort, limit } = chart;
    if (typeof title !== "string" || title.length > 60 || typeof unit !== "string" || unit.length > 12
      || typeof color !== "string" || !/^#[\da-f]{6}$/i.test(color) || typeof labels !== "boolean"
      || !validGrouping(chart) || !["count", "distinct", "sum", "mean", "min", "max"].includes(rollup)
      || !["source", "label", "asc", "desc"].includes(sort) || ![3, 5, 8, 10, 12].includes(limit)) throw new Error(invalid);
    return { title, kind, unit, color, labels, dimension: dimension === null ? null : column(dimension),
      ...(axis !== undefined && { axis: column(axis) }),
      measure: measure === null ? null : column(measure), rollup, sort, limit };
  });
  return { charts: settings, filter_columns: filterColumns.map(column) };
}

// Match settings to the same versioned column references as the filters.
// Only the author's label and the input mode survive closing a dashboard.
function remapControls(controls: readonly FilterControl[], from: readonly number[], to: readonly number[],
  fields: readonly CalculatedField[], sources: number) {
  if (!Array.isArray(controls) || controls.length > from.length) throw new Error(invalid);
  const names = new Set<string>();
  const seen = new Set<number>();
  return controls.map((item: FilterControl) => {
    if (!item) throw new Error(invalid);
    const { column, mode, name } = item;
    const position = from.indexOf(column);
    if (position < 0 || seen.has(column) || !["value", "number", "date"].includes(mode)
      || typeof name !== "string" || name.trim() !== name || name.length > 48 || /\p{Cc}/u.test(name)
      || (name && names.has(name))) throw new Error(invalid);
    if (column >= sources && mode !== "value" && (mode === "number") !== numericField(fields[column - sources]))
      throw new Error("계산 필드에 맞는 공통 필터 방식을 선택하세요.");
    seen.add(column);
    if (name) names.add(name);
    return { column: to[position], mode, name };
  });
}

export async function makeLayout(columns: readonly string[], charts: readonly ChartSpec[], filterColumns: readonly number[],
  fields: readonly CalculatedField[] = [], controls: readonly FilterControl[] = []): Promise<BiLayout> {
  checkColumns(columns);
  const indices = new Map<number, number>();
  const count = columns.length + fields.length;
  function register(index: number) {
    if (index >= columns.length) return index;
    if (columns.indexOf(columns[index]) !== columns.lastIndexOf(columns[index])) throw new Error(ambiguous);
    if (!indices.has(index)) indices.set(index, indices.size);
    return indices.get(index)!;
  }
  // Only source columns use fingerprints. Calculations follow the compacted
  // source columns, so determine the size of that prefix before renumbering.
  const layout = remap(charts, filterColumns, count, register);
  mapFields(fields, columns.length, register);
  checkFieldNames(fields, columns);
  checkChartTypes(charts, fields, columns.length);
  if (!indices.size) register(0); // Anchor an ungrouped COUNT(*) to this result.
  const names = Array.from(indices.keys(), index => fingerprint(columns[index]));
  const hashes = await Promise.all(names);
  const pack = (index: number) => index < columns.length ? indices.get(index)! : indices.size + index - columns.length;
  const packed = fields.length ? remap(charts, filterColumns, count, pack) : layout;
  const settings = remapControls(controls, filterColumns, packed.filter_columns, fields, columns.length);
  return { ...packed, columns: hashes, ...(fields.length ? { fields: mapFields(fields, columns.length, pack) } : {}),
    ...(settings.length ? { controls: settings } : {}) };
}

export async function restoreLayout(layout: BiLayout, columns: readonly string[], masked: readonly string[] = []):
  Promise<{ charts: ChartSpec[]; filterColumns: number[]; fields?: CalculatedField[]; controls?: FilterControl[] }> {
  checkColumns(columns);
  checkColumns(layout.columns);
  if (new Set(layout.columns).size !== layout.columns.length || layout.columns.some(hash => !/^[a-f0-9]{64}$/.test(hash)))
    throw new Error(invalid);
  const available = await Promise.all(columns.map(fingerprint));
  const indices = layout.columns.map(hash => {
    const index = available.indexOf(hash);
    if (index < 0) throw new Error("대시보드에 필요한 열이 없거나 마스킹되었습니다. 조회 결과를 확인하세요.");
    if (index !== available.lastIndexOf(hash)) throw new Error(ambiguous);
    return index;
  });
  const used = new Set<number>();
  function unpack(index: number) {
    if (index >= indices.length) return columns.length + index - indices.length;
    used.add(index);
    return indices[index];
  }
  const fields = mapFields(layout.fields === undefined ? [] : layout.fields, indices.length, unpack);
  checkFieldNames(fields, columns, masked);
  const restored = remap(layout.charts, layout.filter_columns, indices.length + fields.length, unpack);
  checkChartTypes(restored.charts, fields, columns.length);
  const controls = remapControls(layout.controls === undefined ? [] : layout.controls,
    layout.filter_columns, restored.filter_columns, fields, indices.length);
  if (indices.length !== Math.max(1, used.size)) throw new Error(invalid);
  return { charts: restored.charts.map((chart, index) => ({ ...chart, id: index + 1 })), filterColumns: restored.filter_columns,
    ...(fields.length ? { fields } : {}), ...(controls.length ? { controls } : {}) };
}
