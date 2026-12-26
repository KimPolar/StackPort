import type { DatabasePreviewValue } from "./DatabasePreviewGrid";
import type { PostgresCell } from "./PostgresSqlWorkspace";
import type { StatCell } from "./gridStatistics";

export type StatEngine = "postgres" | "mysql" | "sql_server" | "oracle" | "snowflake";
export type DatabaseStatValue = DatabasePreviewValue | (PostgresCell & { hex?: boolean }) | null;

// Catalogs expose declared SQL types, query drivers also use wire names.
// In particular LONG is a MySQL integer but an Oracle text column.
const numbers: Record<StatEngine, RegExp> = {
  postgres: /^(smallint|integer|bigint|int[248]|numeric|decimal|real|double precision|float[48])$/,
  mysql: /^(tinyint|smallint|mediumint|int|integer|bigint|tiny|short|int24|long|longlong|decimal|newdecimal|numeric|float|double|real)$/,
  sql_server: /^(tinyint|smallint|int|bigint|int[1248n]|decimaln?|numericn?|float[48n]?|real|money4?|smallmoney)$/,
  oracle: /^(number|float|binary_float|binary_double)$/,
  snowflake: /^(number|numeric|fixed|decimal|integer|bigint|float|real|double|double precision)$/,
};
const textType = /^(text|ntext|tinytext|mediumtext|longtext|n?varchar2?|n?char|character( varying)?|bpchar|bigvarchar|bigchar|var_string|string|n?clob|long nvarchar)$/;

function binary(value: string): StatCell {
  return /^(?:[a-f\d]{2})*$/i.test(value) ? { kind: "binary", value: value.toLowerCase() } : { kind: "unavailable" };
}

export function databaseStatCell(engine: StatEngine, dataType: string, cell: DatabaseStatValue): StatCell {
  if (cell === null) return { kind: "null" };
  const value = "text" in cell ? cell.text : cell.value;
  if (value === null) return { kind: "null" };
  if (cell.truncated) return { kind: "unavailable" };
  if ("encoding" in cell ? cell.encoding === "hex" : cell.hex) return binary(value);

  const type = dataType.trim().toLowerCase().replace(/\([^()]*\)$/, "").trimEnd();
  if (engine === "postgres" && type === "bytea") {
    return value.startsWith("\\x") ? binary(value.slice(2)) : { kind: "unavailable" };
  }
  if (numbers[engine].test(type)) {
    if (/^[+-]?(?:inf(?:inity)?|nan)$/i.test(value)) return { kind: "other", value };
    return /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(value)
      ? { kind: "number", value } : { kind: "unavailable" };
  }
  // MySQL reports TEXT over the BLOB wire type with a text character set.
  if (textType.test(type) || (engine === "mysql" && /^(?:tiny_|medium_|long_)?blob$/.test(type))) return { kind: "text", value };
  // Oracle catalog previews substitute a placeholder for LONG. Query results
  // include the text and byte count, even for literal placeholder-like data.
  if (engine === "oracle" && type === "long" && "bytes" in cell && cell.bytes !== null) return { kind: "text", value };
  if ((engine === "oracle" || engine === "sql_server") &&
      (value === "[미리보기 미지원]" || value === "[" + dataType + " 미리보기 미지원]")) return { kind: "unavailable" };
  return { kind: "other", value };
}
