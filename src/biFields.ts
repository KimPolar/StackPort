import type { ChartSpec } from "./BiInspector";
import type { Parameter } from "./biData";

export type Operand = { column: number } | { literal: string };
export type CalculatedField = { name: string; column: number } & (
  | { kind: "math"; op: "add" | "subtract" | "multiply" | "divide"; operand: Operand }
  | { kind: "condition"; op: "eq" | "ne" | "lt" | "lte" | "gt" | "gte"; operand: Operand; yes: string; no: string }
  | { kind: "date"; part: "year" | "quarter" | "month" | "day" | "weekday" }
  | { kind: "convert"; format: "number" | "text" }
  | { kind: "window"; rollup: "sum" | "mean" | "min" | "max" | "count" | "distinct"; partition: number | null }
);

export const maxFields = 12;
export const fieldKinds = {
  math: "사칙연산", condition: "조건 분류", date: "날짜 묶기", convert: "형식 변환", window: "그룹별 집계",
} as const;
export const arithmetic = { add: "+ 더하기", subtract: "− 빼기", multiply: "× 곱하기", divide: "÷ 나누기" };
export const comparison = { eq: "= 같음", ne: "≠ 다름", lt: "< 미만", lte: "≤ 이하", gt: "> 초과", gte: "≥ 이상" };
export const periods = { year: "연도", quarter: "분기", month: "연월", day: "일자", weekday: "요일" };
export const formats = { number: "숫자", text: "텍스트" };
const aggregations = ["sum", "mean", "min", "max", "count", "distinct"];

function validText(value: string) {
  return typeof value === "string" && value.length > 0 && value.length <= 48 && value === value.trim() && !/\p{Cc}/u.test(value);
}

export function checkFieldNames(fields: readonly CalculatedField[], columns: readonly string[], masked: readonly string[] = []) {
  const names = new Set(columns);
  const hidden = new Set(masked.map(value => value.trim().toLowerCase()));
  for (const field of fields) {
    if (!validText(field?.name)) throw new Error("필드 이름은 1~48자로 입력하세요.");
    if (names.has(field.name)) throw new Error("원본 열과 다른 계산 필드에 없는 이름을 입력하세요.");
    const name = field.name.toLowerCase();
    if (hidden.has(name) || hidden.has(name.replace(/:\d+$/, "").trimEnd())) throw new Error("마스킹 대상인 이름은 사용할 수 없습니다.");
    names.add(field.name);
  }
}

export function inputs(field: CalculatedField) {
  const refs = [field.column];
  if ("operand" in field && "column" in field.operand) refs.push(field.operand.column);
  if (field.kind === "window" && field.partition !== null) refs.push(field.partition);
  return refs;
}

export function numericField(field: CalculatedField) {
  return field.kind === "window" || field.kind === "math" || (field.kind === "convert" && field.format === "number");
}

// A new threshold can keep its selected label, but a different label or
// data type needs a fresh choice. Keep other filters in place.
export function changesFilter(before: CalculatedField, after: CalculatedField) {
  if (numericField(before) !== numericField(after)) return true;
  if (before.kind !== after.kind) return !numericField(before);
  if (before.kind === "date" && after.kind === "date") return before.part !== after.part;
  return before.kind === "condition" && after.kind === "condition" && (before.yes !== after.yes || before.no !== after.no);
}

export function checkChartTypes(charts: readonly Omit<ChartSpec, "id">[], fields: readonly CalculatedField[], sourceCount: number) {
  const text = (n: number | null | undefined) => n != null && n >= sourceCount && !numericField(fields[n - sourceCount]);
  for (const chart of charts) {
    if ((chart.rollup !== "distinct" && text(chart.measure))
      || (chart.axis !== undefined && chart.kind !== "heatmap" && (text(chart.dimension) || text(chart.axis))))
      throw new Error("차트의 측정값이나 좌표에 사용하는 필드는 숫자여야 합니다.");
  }
}

type Bindings = {
  fields: CalculatedField[]; charts: ChartSpec[]; filters: Parameter[]; pendingColumns: number[];
};

export function fieldUsage(column: number, { fields, charts, filters, pendingColumns }: Bindings) {
  const dependent = fields.find(field => inputs(field).includes(column));
  if (dependent) return "‘" + dependent.name + "’ 계산에서 사용 중입니다.";
  if (charts.some(chart => [chart.dimension, chart.axis, chart.measure].includes(column))) return "차트에서 사용 중입니다.";
  if (pendingColumns.includes(column) || filters.some(item => item.column === column || item.axis === column))
    return "공통 필터에서 사용 중입니다.";
  return "";
}

export function removeField(index: number, sourceCount: number, bindings: Bindings): Bindings {
  const column = sourceCount + index;
  const usage = fieldUsage(column, bindings);
  if (usage || !Number.isInteger(index) || !bindings.fields[index]) throw new Error(usage || "필드를 선택하세요.");
  const shift = (i: number) => i > column ? i - 1 : i;
  const axis = (item: { axis?: number }) => item.axis === undefined ? {} : { axis: shift(item.axis) };
  return {
    fields: mapFields(bindings.fields, sourceCount, shift).filter((_, i) => i !== index),
    charts: bindings.charts.map(chart => ({ ...chart, ...axis(chart),
      dimension: chart.dimension === null ? null : shift(chart.dimension),
      measure: chart.measure === null ? null : shift(chart.measure) })),
    filters: bindings.filters.map(filter => ({ ...filter, ...axis(filter), column: shift(filter.column) })),
    pendingColumns: bindings.pendingColumns.map(shift),
  };
}

// Every reference points backwards. Rebuild the allowlisted fields rather
// than carrying any sample rows or transient editor state into a version.
export function mapFields(fields: readonly CalculatedField[], sourceCount: number, resolve: (index: number) => number) {
  if (!Array.isArray(fields) || fields.length > maxFields) throw new Error("계산 필드는 최대 12개까지 만들 수 있습니다.");
  checkFieldNames(fields, []);
  return fields.map((field: CalculatedField, index): CalculatedField => {
    function ref(n: number, numeric = false) {
      if (!Number.isInteger(n) || n < 0 || n >= sourceCount + index)
        throw new Error("원본 열이나 앞에서 만든 계산 필드를 선택하세요.");
      if (numeric && n >= sourceCount && !numericField(fields[n - sourceCount]))
        throw new Error("‘" + field.name + "’ 계산에 사용하는 필드는 숫자여야 합니다.");
      return resolve(n);
    }
    const { name, kind } = field;
    const column = ref(field.column, kind === "math" || kind === "condition" ||
      (kind === "window" && field.rollup !== "count" && field.rollup !== "distinct"));
    if (kind === "math" || kind === "condition") {
      const { op, operand } = field;
      if (!operand || typeof operand !== "object" || ("literal" in operand) === ("column" in operand))
        throw new Error("대상 열이나 숫자 상수를 선택하세요.");
      let target: Operand;
      if ("column" in operand) target = { column: ref(operand.column, true) };
      else {
        const { literal } = operand;
        if (typeof literal !== "string" || literal.length > 64 || !/^-?[0-9]+(?:\.[0-9]+)?$/.test(literal))
          throw new Error("숫자 상수를 소수점과 부호를 포함해 64자 이내로 입력하세요.");
        if (op === "divide" && !/[1-9]/.test(literal)) throw new Error("0으로 나눌 수 없습니다.");
        target = { literal };
      }
      if (kind === "math" && typeof op === "string" && Object.hasOwn(arithmetic, op))
        return { name, column, kind, op: field.op, operand: target };
      if (kind === "condition" && typeof op === "string" && Object.hasOwn(comparison, op)) {
        const { yes, no } = field;
        if (!validText(yes) || !validText(no) || yes === no) throw new Error("참과 거짓에 서로 다른 이름을 1~48자로 입력하세요.");
        return { name, column, kind, op: field.op, operand: target, yes, no };
      }
    }
    if (kind === "date" && typeof field.part === "string" && Object.hasOwn(periods, field.part))
      return { name, column, kind, part: field.part };
    if (kind === "convert" && typeof field.format === "string" && Object.hasOwn(formats, field.format))
      return { name, column, kind, format: field.format };
    if (kind === "window" && aggregations.includes(field.rollup))
      return { name, column, kind, rollup: field.rollup, partition: field.partition === null ? null : ref(field.partition) };
    throw new Error("계산 유형과 연산자를 확인하세요.");
  });
}
