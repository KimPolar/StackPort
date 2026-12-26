export type GridClipboardCell = { value: string | null; textual: boolean; kind?: string; dataType?: string };
type Destination = { engine: "sqlite" | "postgres"; schema?: string; table: string };

const utf8 = new TextEncoder();
const decimal = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;

function validText(value: string) {
  // Reject unpaired UTF-16 surrogates before clipboard conversion replaces them.
  if (typeof value !== "string" || /[\0\ud800-\udfff]/u.test(value)) throw new Error("NUL 문자나 손상된 문자가 포함되어 있습니다.");
  return value;
}

function checkInteger(value: string, bits = 64) {
  if (!/^[+-]?\d{1,19}$/.test(value)) throw new Error("정수 표기를 확인하세요.");
  const n = BigInt(value);
  if (BigInt.asIntN(bits, n) !== n) throw new Error("정수 범위를 벗어났습니다.");
}

function checkPostgres(type: string, value: string) {
  switch (type) {
    case "int2": case "smallint": return checkInteger(value, 16);
    case "int4": case "integer": return checkInteger(value, 32);
    case "int8": case "bigint": return checkInteger(value);
    case "bool": case "boolean":
      if (!/^(true|false|t|f)$/.test(value)) throw new Error("불리언 값을 확인하세요.");
      return;
    case "json": case "jsonb":
      try { JSON.parse(value); } catch { throw new Error("JSON 값을 확인하세요."); }
      return;
    case "bytea": {
      // Match json_import.rs: bytea_output may be either hex or escape.
      const valid = value.startsWith("\\x") ? /^(?:[0-9a-f]{2})*$/i.test(value.slice(2))
        : /^(?:[\x20-\x5b\x5d-\x7e]|\\\\|\\[0-3][0-7]{2})*$/.test(value);
      if (!valid) throw new Error("bytea의 HEX 또는 이스케이프 표기를 확인하세요.");
      return;
    }
  }
  if (/^(?:(?:numeric|decimal)(?:\(\d+(?:,\s*-?\d+)?\))?|real|float[48]|double precision)$/.test(type) &&
      !decimal.test(value) && !/^(?:NaN|-?Infinity)$/.test(value)) throw new Error("숫자 표기를 확인하세요.");
}

// Match the SQLite SQL backup writer. Re-reading a decimal literal in SQLite
// can land one ULP away. Rebuild the finite double by exact powers of two.
function sqliteReal(value: string, sql: boolean) {
  if (value === "inf" || value === "-inf") return value === "inf" ? "9e999" : "-9e999";
  const number = Number(value);
  if (!decimal.test(value) || !Number.isFinite(number) || (number === 0 && /[1-9]/.test(value.split(/[eE]/)[0]))) {
    throw new Error("실수 표기를 확인하세요.");
  }
  if (!sql) return value;
  if (!number) return Object.is(number, -0) ? "-0.0" : "0.0";
  if (Number.isSafeInteger(number)) return number + ".0";
  const bytes = new DataView(new ArrayBuffer(8));
  bytes.setFloat64(0, Math.abs(number));
  const bits = bytes.getBigUint64(0);
  const exponent = Number(bits >> 52n);
  let mantissa = (bits & ((1n << 52n) - 1n)) | (exponent ? 1n << 52n : 0n);
  let scale = (exponent || 1) - 1075;
  while (mantissa % 2n === 0n) { mantissa /= 2n; scale++; }
  let expression = "CAST(" + (number < 0 ? -mantissa : mantissa) + " AS REAL)";
  for (let left = Math.abs(scale); left > 0; left -= 52) {
    expression += (scale < 0 ? " / " : " * ") + 2 ** Math.min(left, 52);
  }
  return "(" + expression + ")";
}

function quote(text: string) {
  return "'" + text.replaceAll("'", "''") + "'";
}

function sqliteText(text: string) {
  if (!/[\r\n]/.test(text)) return quote(text);
  // Windows clipboard line-ending normalization must not change cell values.
  // Keep the concatenation tree shallow even for thousands of line breaks.
  const parts = text.split(/([\r\n])/).filter(Boolean).map(part =>
    part === "\r" ? "char(13)" : part === "\n" ? "char(10)" : quote(part));
  function join(start: number, end: number): string {
    if (end - start === 1) return parts[start];
    const mid = Math.floor((start + end) / 2);
    return "(" + join(start, mid) + " || " + join(mid, end) + ")";
  }
  return join(0, parts.length);
}

function encodeCell(cell: GridClipboardCell, sql: boolean, postgresType?: string) {
  if (!cell || ("truncated" in cell && cell.truncated) || ("lossy_text" in cell && cell.lossy_text)) {
    throw new Error("원본 값을 확인할 수 없습니다.");
  }
  const { kind, value } = cell;
  if (postgresType !== undefined) {
    if (cell.dataType !== postgresType) throw new Error("열의 데이터 타입이 일치하지 않습니다.");
    if (value === null) return sql ? "NULL" : null;
    checkPostgres(postgresType, validText(value));
    // Keep the server's input syntax, including bytea, arrays and decimals.
    // Never interpolate the supplied type label as a SQL cast.
    return sql ? "E" + quote(value.replaceAll("\\", "\\\\").replaceAll("\r", "\\r").replaceAll("\n", "\\n")) : value;
  }
  if (kind === "null" && value === null) return sql ? "NULL" : null;
  if (value === null) throw new Error("SQLite NULL 표기를 확인하세요.");
  validText(value);
  if (kind === "text") return sql ? sqliteText(value) : value;
  if (kind === "integer") {
    checkInteger(value);
    return sql ? value : { integer: value };
  }
  if (kind === "real") {
    const literal = sqliteReal(value, sql);
    return sql ? literal : { real: value };
  }
  throw new Error("이 SQLite 타입은 원본을 복사할 수 없습니다.");
}

function insertHeader(destination: Destination, columns: readonly string[]) {
  const postgres = destination.engine === "postgres";
  function identifier(name: string) {
    if (!validText(name).trim()) throw new Error("스키마, 테이블 또는 열 이름이 비어 있습니다.");
    if (postgres && utf8.encode(name).length > 63) throw new Error("PostgreSQL 식별자는 UTF-8 기준 63바이트까지 지원합니다.");
    return '"' + name.replaceAll('"', '""') + '"';
  }
  const names = postgres ? columns : columns.map(name => name.replace(/[A-Z]/g, letter => letter.toLowerCase()));
  if (new Set(names).size !== names.length) throw new Error("중복된 열 이름은 SQL INSERT에 사용할 수 없습니다. 별칭을 지정하세요.");
  const schema = destination.schema ? identifier(destination.schema) + "." : "";
  return "INSERT INTO " + schema + identifier(destination.table) + " (" + columns.map(identifier).join(", ") + ") VALUES\n";
}

export function encodeGridClipboard(format: "json" | "sql", columns: readonly string[],
  rows: readonly (readonly GridClipboardCell[])[], destination: Destination): string {
  if (!columns.length || !rows.length) throw new Error("복사할 열과 행을 선택하세요.");
  const sql = format === "sql";
  // Match the StackPort JSON file import envelope and limits (json_import.rs).
  if (!sql && (columns.length > 64 || rows.length > 1000)) throw new Error("JSON은 64열, 1,000행 이내로 나누어 복사하세요.");
  if (rows.some(row => row.length !== columns.length)) throw new Error("결과의 열 수가 일치하지 않습니다.");
  for (const name of columns) validText(name);
  const postgres = destination.engine === "postgres";
  const typed = postgres ? columns.map((name, i) => {
    const type = rows[0][i]?.dataType;
    if (!type || !validText(type).trim()) throw new Error((i + 1) + "열의 PostgreSQL 데이터 타입을 확인할 수 없습니다.");
    return { name, data_type: type };
  }) : undefined;
  const header = sql ? insertHeader(destination, columns) :
    '{"format":"stackport.' + destination.engine + '-results","version":1,"columns":' + JSON.stringify(typed ?? columns) + ',"rows":[';
  const suffix = sql ? ";" : "]}";
  const parts = [header];
  let bytes = utf8.encode(header).length + suffix.length;
  for (const [index, row] of rows.entries()) {
    const values = Array.from(row, (cell, column) => {
      try { return encodeCell(cell, sql, typed?.[column].data_type); }
      catch (error) { throw new Error((index + 1) + "행 " + (column + 1) + "열 · " + (error as Error).message); }
    });
    const line = (index ? (sql ? ",\n" : ",") : "") + (sql ? "(" + values.join(", ") + ")" : JSON.stringify(values));
    bytes += utf8.encode(line).length;
    if (bytes > 4 * 1024 * 1024) throw new Error("복사할 내용을 UTF-8 기준 4 MiB 이내로 줄이세요.");
    parts.push(line);
  }
  return parts.join("") + suffix;
}
