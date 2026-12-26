import assert from "node:assert/strict";
import { test } from "node:test";
import { calendarParts, calendarValue, cellTool } from "../src/cellCalendar.ts";

test("recognizes actual date/time and JSON types without matching unrelated text types", () => {
  for (const type of ["date", "DateTime(6)", "timestamp", "TIMESTAMPTZ", "timestamp(6) with time zone", "time without time zone"]) {
    assert.equal(cellTool(type), "date");
  }
  for (const type of ["json", "JSONB"]) assert.equal(cellTool(type), "json");
  for (const type of ["text", "date[]", "jsonb[]", "candidate", "datetime_note"]) assert.equal(cellTool(type), "plain");
});

test("calendar preserves the original offset, separator, fractional seconds and seconds precision", () => {
  for (const tail of ["T23:30:09.000001-11:00", " 01:45:09.123456789+0900", "T02:30:00Z", " 00:00:00+00", " 01:02"]) {
    const original = calendarParts("2024-12-31" + tail, "timestamp");
    assert.equal(calendarValue(original, { date: "2025-01-01" }), "2025-01-01" + tail);
  }
  assert.equal(calendarValue(calendarParts("12:00:04.003+09", "time"), { time: "09:05" }), "09:05:00.003+09");
  assert.equal(calendarValue(calendarParts("2025-01-01T07:00:01.004Z", "text"), { time: "18:03:59" }), "2025-01-01T18:03:59.004Z");
});

test("never overwrites unrecognized values or accepts partial dates and invalid clocks", () => {
  for (const value of ["2023-02-29", "0000-01-01", "1900-02-29", "2019-04-31", "infinity",
    "2024-08-08 BC", "2019-10-31T24:00:00Z", "21:44:02+25", "01:02.333", "12:00:60", " 2024-10-01"]) {
    assert.equal(calendarParts(value, "date"), null);
  }
  const date = calendarParts("2000-02-29", "DATE");
  assert.equal(calendarValue(date, { date: "2001-02-29" }), null);
  assert.equal(calendarValue(date, { date: "2024-02-29" }), "2024-02-29");
});

test("initializes a blank typed value without adding a time to a date", () => {
  assert.equal(calendarValue(calendarParts("", "date"), { date: "2024-01-01" }), "2024-01-01");
  assert.equal(calendarValue(calendarParts("", "timestamp"), { date: "2024-01-01" }), "2024-01-01 00:00:00");
  assert.equal(calendarValue(calendarParts("", "time(3)"), { time: "01:04" }), "01:04:00");
});
