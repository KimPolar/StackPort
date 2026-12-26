// Edit wall-clock parts directly. A JS Date round-trip could move a date across
// midnight or round away fractional seconds from a database timestamp.
export type CalendarParts = {
  date: string | null; time: string | null; separator: string; fraction: string; zone: string;
};

const calendarType = /^(?:date|datetime2?|timestamp(?:tz)?|time(?:tz)?)(?:\s*\(\d+\))?(?: (?:with(?: local)?|without) time zone)?$/i;

export function cellTool(type: string) {
  const normalized = type.trim();
  if (calendarType.test(normalized)) return "date";
  if (/^jsonb?$/i.test(normalized)) return "json";
  return "plain";
}

function validDate(value: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [year, month, day] = value.split("-").map(Number);
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  return year > 0 && month >= 1 && month <= 12 && day >= 1 &&
    day <= [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
}

const clock = /^(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?$/;

export function calendarParts(value: string, type: string): CalendarParts | null {
  const empty = { zone: "", fraction: "", separator: " " };
  if (!value) {
    const normalized = type.trim();
    const timeOnly = /^time(?:tz)?(?:$|[ (])/i.test(normalized);
    const withTime = timeOnly || /^(?:timestamp|datetime)/i.test(normalized);
    return { ...empty, date: timeOnly ? null : "", time: withTime ? "" : null };
  }
  if (validDate(value)) return { ...empty, date: value, time: null };
  const parts = /^(?:(\d{4}-\d\d-\d\d)([ T]))?(\d\d:\d\d(?::\d\d)?)(\.\d{1,9})?(Z|[+-](?:[01]\d|2[0-3])(?::?[0-5]\d)?)?$/.exec(value);
  if (!parts) return null;
  const [, date, separator, time, fraction, zone] = parts;
  if ((date && !validDate(date)) || !clock.test(time) || (fraction && time.length !== 8)) return null;
  return { date: date ?? null, time, separator: separator ?? " ", fraction: fraction ?? "", zone: zone ?? "" };
}

export function calendarValue(parts: CalendarParts, change: { date: string } | { time: string }): string | null {
  const date = "date" in change ? change.date : parts.date;
  let time = "time" in change ? change.time : parts.time;
  if (date !== null && !validDate(date)) return null;
  if (time === null) return date;
  if (!time && !("time" in change)) time = "00:00:00";
  if (!clock.test(time)) return null;
  if (time.length === 5 && (parts.time?.length !== 5 || parts.fraction)) time += ":00";
  return (date === null ? "" : date + parts.separator) + time + parts.fraction + parts.zone;
}
