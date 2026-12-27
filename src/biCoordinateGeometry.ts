import { decimal, decimals, validValue } from "./biChartGeometry";

// Subtract exact decimal values first: adjacent integers may both be above
// Number.MAX_SAFE_INTEGER or far below the smallest positive JS number.
const precision = 1_000_000_000_000n;
const ratio = (part: bigint, span: bigint) =>
  Number((part * precision + span / 2n) / span) / Number(precision);

export function coordinateScale(raw: readonly string[]) {
  if (!raw.length || !raw.every(validValue)) return null;
  const { values, places } = decimals(raw);
  const low = values.reduce((a, b) => a < b ? a : b);
  const high = values.reduce((a, b) => a > b ? a : b);
  const span = high - low;
  const positions = values.map(value => span ? ratio(value - low, span) : .5);
  if (new Set(positions).size !== new Set(values).size) return null;
  // A quarter of the span needs at most two more decimal places.
  const ticks = (span ? [0, 1, 2, 3, 4] : [2]).map(i => {
    const delta = BigInt(i) * 25n * span;
    return { position: i / 4, value: decimal(low * 100n + delta, places + 2), delta: decimal(delta, places + 2) };
  });
  return { positions, ticks };
}

export function bubbleRadii(raw: readonly string[], maxRadius: number) {
  if (!raw.length || !raw.every(validValue)) return null;
  const { values } = decimals(raw);
  if (values.some(value => value < 0n)) return null;
  const max = values.reduce((a, b) => a > b ? a : b);
  const radii = values.map(value => max ? maxRadius * Math.sqrt(ratio(value, max)) : 0);
  if (radii.some((radius, i) => !radius && values[i]) || new Set(radii).size !== new Set(values).size) return null;
  return radii;
}

// Equirectangular, west to east and north to south, matching the embedded map.
export function worldCoordinates(longitude: string, latitude: string) {
  if (!validValue(longitude) || !validValue(latitude)) return null;
  const { values: [lon, lat], places } = decimals([longitude, latitude]);
  const unit = 10n ** BigInt(places);
  const west = -180n * unit, north = 90n * unit;
  if (lon < west || lon > -west || lat < -north || lat > north) return null;
  return { x: ratio(lon - west, -2n * west) * 360, y: ratio(north - lat, 2n * north) * 180 };
}

// Zero is neutral. Negative and positive values use separate half-scales so
// small negative values remain legible even when positive values dominate.
export function heatScale(raw: readonly string[]) {
  if (!raw.length || !raw.every(validValue)) return null;
  const { values, places } = decimals(raw);
  const min = values.reduce((a, b) => a < b ? a : b, 0n);
  const max = values.reduce((a, b) => a > b ? a : b, 0n);
  const intensities = values.map(value => value === 0n ? 0 : value < 0n ? -ratio(-value, -min) : ratio(value, max));
  return { low: decimal(min, places), high: decimal(max, places), intensities };
}
