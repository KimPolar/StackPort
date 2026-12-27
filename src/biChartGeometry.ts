// The aggregation layer emits canonical decimal strings. Keep the full
// precision until the one division that maps a value to a drawing coordinate.
const resolution = 1_000_000_000_000n;
const ratio = (a: bigint, b: bigint) => Number((a * resolution + b / 2n) / b) / Number(resolution);

export function validValue(value: string) {
  return value.length <= 4096 && /^-?\d+(?:\.\d+)?$/.test(value);
}

export function decimals(raw: readonly string[]) {
  const parts = raw.map(value => value.split("."));
  const places = Math.max(...parts.map(([, fraction]) => fraction?.length ?? 0));
  const values = parts.map(([whole, fraction = ""]) => BigInt(whole + fraction.padEnd(places, "0")));
  return { values, places };
}

export function decimal(value: bigint, places: number) {
  const digits = (value < 0n ? -value : value).toString().padStart(places + 1, "0");
  const fraction = places ? digits.slice(-places).replace(/0+$/, "") : "";
  return (value < 0n ? "-" : "") + digits.slice(0, digits.length - places) + (fraction ? "." + fraction : "");
}

// Grid steps are a multiple of the smallest data unit, including for counts.
export function linearScale(raw: readonly string[]) {
  if (!raw.length || !raw.every(validValue)) return null;
  const { values, places } = decimals(raw);
  const min = values.reduce((a, b) => a < b ? a : b, 0n);
  const max = values.reduce((a, b) => a > b ? a : b, 0n);
  const span = max - min || 10n ** BigInt(places);
  const target = (span + 3n) / 4n;
  const order = 10n ** BigInt(target.toString().length - 1);
  const step = [order, 2n * order, 5n * order / 2n, 5n * order, 10n * order].find(size => size >= target)!;
  const low = -((-min + step - 1n) / step) * step;
  const high = max === min ? span : (max + step - 1n) / step * step;
  const position = (value: bigint) => ratio(value - low, high - low);
  const ticks = [];
  for (let value = low; value <= high; value += step) {
    ticks.push({ value: decimal(value, places), position: position(value) });
  }
  const zero = position(0n);
  const positions = values.map(position);
  // Distinct measures must not be rendered as equal, even at extreme scales.
  const coordinates = new Map<number, bigint>([[zero, 0n]]);
  for (const [i, at] of positions.entries()) {
    if (coordinates.has(at) && coordinates.get(at) !== values[i]) return null;
    coordinates.set(at, values[i]);
  }
  return { ticks, zero, positions };
}

export function pieFractions(raw: readonly string[]) {
  if (!raw.length || !raw.every(validValue)) return null;
  const { values } = decimals(raw);
  if (values.some(value => value < 0n)) return null;
  const sum = values.reduce((a, b) => a + b, 0n);
  if (sum === 0n) return null;
  let accumulated = 0n;
  const parts = [];
  for (const value of values) {
    const start = ratio(accumulated, sum);
    accumulated += value;
    const end = ratio(accumulated, sum);
    if (start === end && value) return null;
    const tenths = Number((value * 1000n + sum / 2n) / sum);
    const percent = value && !tenths ? "<0.1%" : tenths === 1000 && value !== sum ? ">99.9%" : tenths / 10 + "%";
    parts.push({ start, end, percent });
  }
  return parts;
}

// Direct labels for pies without a separate legend. Sort each half by the
// height of the sector midpoint, reserving space even for zero-width slices.
export function pieLabels(slices: readonly { start: number; end: number }[]) {
  const items = slices.map(({ start, end }) => {
    const angle = (start + end) * Math.PI;
    return { right: start + end <= 1, x: 280 + Math.sin(angle) * 104, y: 140 - Math.cos(angle) * 104,
      row: 0, compact: false };
  });
  for (const right of [true, false]) {
    const side = items.filter(item => item.right === right).sort((a, b) => a.y - b.y);
    const compact = side.length > 6;
    const gap = compact ? 19 : 36;
    let last = -Infinity;
    for (const [index, item] of side.entries()) {
      const limit = 254 - (side.length - 1 - index) * gap;
      item.row = last = Math.min(limit, Math.max(36, item.y, last + gap));
      item.compact = compact;
    }
  }
  return items;
}

// Every label is also available unabridged via the button name.
export function shortNumber(value: string, digits = 4) {
  const [integer, fraction = ""] = value.replace(/^-/, "").split(".");
  const full = integer + fraction;
  const first = full.search(/[1-9]/);
  if (first < 0) return "0";
  let exponent = integer.length - first - 1;
  const significant = full.slice(first);
  const rounded = /[1-9]/.test(significant.slice(digits));
  let head = String(Number(significant.slice(0, digits)) + (significant[digits] >= "5" ? 1 : 0));
  if (head.length > digits) { head = "1"; exponent++; }
  const rest = head.slice(1).replace(/0+$/, "");
  return (rounded ? "≈" : "") + (value.startsWith("-") ? "-" : "") + head[0] + (rest ? "." + rest : "") + "e" + exponent;
}
