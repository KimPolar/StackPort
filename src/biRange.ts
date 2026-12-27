import type { DataSet } from "./biAggregate";
import type { Parameter } from "./biData";
import { calendarParts } from "./cellCalendar";
import { canonicalNumber, parseDecimal, type StatCell } from "./gridStatistics";

export type RangeKind = "number" | "date";

function numeric(value: string) {
  const decimal = parseDecimal(value);
  return decimal && canonicalNumber(decimal);
}

function cellValue(cell: StatCell | undefined, kind: RangeKind) {
  if (!cell || typeof cell.value !== "string") return null;
  if (kind === "number") return cell.kind === "number" ? numeric(cell.value) : null;
  // Use the day written in the source, even when its offset crosses UTC midnight.
  if (cell.kind !== "text" && cell.kind !== "other") return null;
  return calendarParts(cell.value, "date")?.date || null;
}

function bound(input: string, kind: RangeKind) {
  const value = input.trim();
  if (!value) return "";
  if (kind === "date") return calendarParts(value, "date")?.date === value ? value : null;
  // Slider stops can be longer than the original 1,024-character decimal
  // literal after canonicalNumber expands an exponent (up to 1,024 places).
  if (value.length > 1024 && value.length <= 2048 && /^-?(?:0|[1-9]\d*)(?:\.\d*[1-9])?$/.test(value)) return value;
  return numeric(value);
}

function wholeLength(value: string) {
  const point = value.indexOf(".");
  return point === -1 ? value.length : point;
}

// Equal-width integer parts of canonical positive decimals, and ISO days,
// are already in lexical order. Numeric input never passes through Number.
function compare(a: string, b: string, kind: RangeKind) {
  if (a === b) return 0;
  const lexical = a < b ? -1 : 1;
  if (kind === "date" || (a[0] === "-") !== (b[0] === "-")) return lexical;
  const magnitude = wholeLength(a) - wholeLength(b) || lexical;
  return a[0] === "-" ? -magnitude : magnitude;
}

export function rangeDomain(data: DataSet, column: number, kind: RangeKind) {
  const unique = new Set<string>();
  let valid = 0;
  for (const row of data.rows) {
    const value = cellValue(row[column], kind);
    if (value === null) continue;
    unique.add(value);
    valid++;
  }
  return { values: [...unique].sort((a, b) => compare(a, b, kind)), valid };
}

export function rangeFilter(column: number, kind: RangeKind, lower: string, upper: string): Parameter {
  const start = bound(lower, kind), end = bound(upper, kind);
  if (start === null || end === null) throw new Error(kind === "date"
    ? "날짜를 연도-월-일 형식으로 입력하세요." : "숫자 범위에는 쉼표 없이 숫자를 입력하세요.");
  if (!start && !end) throw new Error("범위의 시작이나 끝을 입력하세요.");
  if (start && end && compare(start, end, kind) > 0) throw new Error(kind === "date"
    ? "시작일이 종료일보다 늦습니다." : "최솟값이 최댓값보다 큽니다.");
  const label = start && end ? start + " ~ " + end
    : start ? start + (kind === "date" ? "부터" : " 이상")
    : end + (kind === "date" ? "까지" : " 이하");
  return {
    column, range: { kind, lower: start, upper: end },
    values: [{ key: JSON.stringify([kind, start, end]), label }],
    accepts(row, filter) {
      const value = cellValue(row[filter.column], kind);
      return value !== null && (!start || compare(value, start, kind) >= 0) && (!end || compare(value, end, kind) <= 0);
    },
  };
}

// Locate the first included stop on the left, the last on the right.
// Clamping is for display only. An entered bound survives a data refresh.
export function rangePosition(values: readonly string[], kind: RangeKind, input: string, side: "lower" | "upper") {
  if (!values.length) return 0;
  const target = bound(input, kind);
  const last = values.length - 1;
  if (!target) return side === "lower" ? 0 : last;
  let low = 0, high = values.length;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    const order = compare(values[mid], target, kind);
    if (order === 0) return mid;
    if (order < 0) low = mid + 1;
    else high = mid;
  }
  return side === "lower" ? Math.min(low, last) : Math.max(0, low - 1);
}
