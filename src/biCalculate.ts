import { category, datasetRowLimit, type DataSet } from "./biAggregate";
import { inputs, maxFields, type CalculatedField } from "./biFields";
import { calendarParts } from "./cellCalendar";
import { canonicalNumber, parseDecimal, type Decimal, type StatCell } from "./gridStatistics";

type WindowField = Extract<CalculatedField, { kind: "window" }>;
type Result = { cell: StatCell; roundedHere?: boolean };
type FieldStats = { missing: number; rounded: number; nulls: number };
const unavailable: Result = { cell: { kind: "unavailable" } };
const sqlNull: Result = { cell: { kind: "null" } };

function result(kind: "number" | "text", value: string, roundedHere = false): Result {
  // Downstream chart calculations also require decimal inputs of at most 1024 characters.
  return value.length <= 1024 ? { cell: { kind, value }, roundedHere } : unavailable;
}

// Preserve precision provenance for charts, but count a rounding event only
// in the field that performed the division or average.
function markRounding(value: Result, inherited: boolean): Result {
  if ((inherited || value.roundedHere) && value.cell.value !== undefined) value.cell.rounded = true;
  return value;
}

function numeric(cell: StatCell | undefined) {
  return cell?.kind === "number" && typeof cell.value === "string" ? parseDecimal(cell.value) : null;
}

function align(left: Decimal, right: Decimal) {
  const scale = Math.max(left.scale, right.scale);
  const a = left.digits * 10n ** BigInt(scale - left.scale);
  const b = right.digits * 10n ** BigInt(scale - right.scale);
  return { a, b, scale };
}

// Quantize only division and averages. Round the magnitude so negative ties
// go away from zero too, without losing digits from the integer part.
function divide(numerator: Decimal, denominator: Decimal): Result {
  const { a, b } = align(numerator, denominator);
  if (!b) return unavailable;
  const magnitude = (a < 0n ? -a : a) * 1_000_000_000_000n;
  const divisor = b < 0n ? -b : b;
  const sign = (a < 0n) === (b < 0n) ? 1n : -1n;
  const digits = (magnitude + divisor / 2n) / divisor * sign;
  return result("number", canonicalNumber({ digits, scale: 12 }), magnitude % divisor !== 0n);
}

function datePart(raw: string, part: Extract<CalculatedField, { kind: "date" }>["part"]) {
  const date = calendarParts(raw, "date")?.date;
  if (!date) return unavailable;
  // Read the calendar date as written. An offset in the source timestamp
  // must not move the result across a day, month or year boundary.
  switch (part) {
    case "year": return result("text", date.slice(0, 4));
    case "quarter": return result("text", date.slice(0, 4) + "-Q" + Math.ceil(Number(date.slice(5, 7)) / 3));
    case "month": return result("text", date.slice(0, 7));
    case "day": return result("text", date);
    case "weekday": return result("text", "일월화수목금토"[new Date(date + "T00:00:00Z").getUTCDay()] + "요일");
  }
}

function calculate(row: StatCell[], field: Exclude<CalculatedField, WindowField>): Result {
  const cell = row[field.column];
  if (cell?.kind === "null") return sqlNull;
  if (!cell || cell.kind === "unavailable" || cell.kind === "binary" || typeof cell.value !== "string") return unavailable;
  if (field.kind === "date") return datePart(cell.value, field.part);
  if (field.kind === "convert") {
    if (field.format === "text") return result("text", cell.value);
    const parsed = parseDecimal(cell.value);
    return parsed ? result("number", canonicalNumber(parsed)) : unavailable;
  }

  const operand = "column" in field.operand ? row[field.operand.column] : { kind: "number" as const, value: field.operand.literal };
  if (operand?.kind === "null") return sqlNull;
  const left = numeric(cell), right = numeric(operand);
  if (!left || !right) return unavailable;
  if (field.op === "divide") return divide(left, right);
  if (field.op === "multiply") {
    return result("number", canonicalNumber({ digits: left.digits * right.digits, scale: left.scale + right.scale }));
  }
  const { a, b, scale } = align(left, right);
  if (field.kind === "math") return result("number", canonicalNumber({ digits: field.op === "add" ? a + b : a - b, scale }));
  const match = { eq: a === b, ne: a !== b, lt: a < b, lte: a <= b, gt: a > b, gte: a >= b };
  return result("text", match[field.op] ? field.yes : field.no);
}

type Group = { count: number; value?: Decimal; keys?: Set<string>; invalid?: boolean; rounded?: true; indices: number[] };

function collect(group: Group, cell: StatCell | undefined, rollup: WindowField["rollup"]) {
  if (cell?.kind === "null" || group.invalid) return;
  if (rollup === "count" || rollup === "distinct") {
    const key = category(cell)?.key;
    if (key === undefined) group.invalid = true;
    else if (rollup === "distinct") (group.keys ??= new Set()).add(key);
    else group.count++;
    return;
  }
  const value = numeric(cell);
  if (!value) { group.invalid = true; return; }
  group.count++;
  if (!group.value) {
    group.value = value;
    group.rounded = cell?.rounded;
    return;
  }
  const { a, b, scale } = align(group.value, value);
  if (rollup === "sum" || rollup === "mean") {
    group.value = { digits: a + b, scale };
    group.rounded ||= cell?.rounded;
  } else if (rollup === "min" ? b < a : b > a) {
    group.value = value;
    group.rounded = cell?.rounded;
  } else if (a === b) group.rounded ||= cell?.rounded;
}

function summarize(group: Group, rollup: WindowField["rollup"]): Result {
  if (group.invalid) return unavailable;
  if (rollup === "count") return result("number", String(group.count));
  if (rollup === "distinct") return result("number", String(group.keys?.size ?? 0));
  if (!group.value) return sqlNull;
  if (rollup === "mean") return divide(group.value, { digits: BigInt(group.count), scale: 0 });
  return result("number", canonicalNumber(group.value));
}

// Evaluate windows on the input snapshot before shared chart filters. SQL
// NULL is ignored. An unreadable input cannot yield a reliable group total.
function windowValues(rows: StatCell[][], { partition, column, rollup }: WindowField) {
  const values: Result[] = Array(rows.length).fill(unavailable);
  const groups = new Map<string, Group>();
  rows.forEach((row, index) => {
    const key = partition === null ? "all" : category(row[partition])?.key;
    if (key === undefined) return;
    const group: Group = groups.get(key) ?? { count: 0, indices: [] };
    group.indices.push(index);
    collect(group, row[column], rollup);
    groups.set(key, group);
  });
  for (const group of groups.values()) {
    const value = markRounding(summarize(group, rollup), !!group.rounded);
    for (const index of group.indices) values[index] = value;
  }
  return values;
}

export function calculateFields<T extends DataSet>(source: T, fields: readonly CalculatedField[]): { data: T; stats: FieldStats[] } {
  if (source.rows.length > datasetRowLimit || fields.length > maxFields)
    throw new RangeError("계산 필드는 최대 10,000행, " + maxFields + "개까지 지원합니다.");
  if (!fields.length) return { data: source, stats: [] };
  const columns = [...source.columns];
  const rows = source.rows.map(row => row.slice(0, columns.length));
  const stats = fields.map(field => {
    const stat = { missing: 0, rounded: 0, nulls: 0 };
    const refs = inputs(field);
    const values = field.kind === "window" ? windowValues(rows, field) :
      rows.map(row => markRounding(calculate(row, field), refs.some(index => row[index]?.rounded)));
    values.forEach(({ cell, roundedHere }, i) => {
      rows[i][columns.length] = cell;
      if (cell.kind === "unavailable") stat.missing++;
      if (cell.kind === "null") stat.nulls++;
      if (roundedHere) stat.rounded++;
    });
    columns.push(field.name);
    return stat;
  });
  return { data: { ...source, columns, rows }, stats };
}
