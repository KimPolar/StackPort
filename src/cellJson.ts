type Mode = "pretty" | "compact" | "check";
const maxDepth = 64;
const utf8 = new TextEncoder();

// Parse the syntax, but never materialize JS objects or numbers. Editing a cell
// must preserve duplicate keys, decimal precision, key order and escape spelling.
export function formatCellJson(value: string, mode: Mode, maxBytes: number): string {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new Error("JSON 셀의 크기 제한을 확인하세요.");
  const limit = Math.min(maxBytes, 1024 * 1024);
  const tooLarge = "JSON 셀의 크기는 UTF-8 기준 " + limit.toLocaleString("ko-KR") + "바이트까지 허용됩니다.";
  if (value.length > limit) throw new Error(tooLarge);
  const bytes = utf8.encode(value).length;
  if (bytes > limit) throw new Error(tooLarge);
  // Only ASCII whitespace changes, so the extra bytes for Unicode stay constant.
  let outputBytes = bytes - value.length;
  const parts: string[] = [];
  const literal = /true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;
  let at = 0;
  function fail(reason: string): never {
    let line = 1, column = 1;
    for (let i = 0; i < at; i++) {
      if (value[i] === "\r" || value[i] === "\n") {
        if (value[i] === "\r" && value[i + 1] === "\n") i++;
        line++;
        column = 1;
      } else {
        if (value.codePointAt(i)! > 0xffff) i++;
        column++;
      }
    }
    throw new Error("JSON " + line + "행 " + column + "열 · " + reason);
  }
  function emit(part: string) {
    if (mode === "check") return;
    outputBytes += part.length;
    if (outputBytes > limit) throw new Error("서식을 적용하면 크기 제한을 넘습니다. " + tooLarge);
    parts.push(part);
  }
  function skipSpace() {
    while (at < value.length && /[ \t\r\n]/.test(value[at])) at++;
  }
  function readString() {
    const start = at++;
    while (at < value.length) {
      const ch = value[at];
      if (ch === '"') {
        emit(value.slice(start, ++at));
        return;
      }
      if (ch < " ") fail("문자열 안의 제어 문자를 이스케이프하세요.");
      if (ch === "\\") {
        at++;
        if (value[at] === "u") {
          for (let i = 0; i < 4; i++) {
            at++;
            if (at === value.length || !/[0-9a-fA-F]/.test(value[at])) fail("유니코드 이스케이프에는 16진수 네 자리가 필요합니다.");
          }
        } else if (at === value.length || !/["\\/bfnrt]/.test(value[at])) fail("이스케이프 문자를 확인하세요.");
      }
      at++;
    }
    fail("문자열을 큰따옴표로 닫으세요.");
  }
  function read(depth: number) {
    skipSpace();
    const ch = value[at];
    if (ch === '"') return readString();
    if (ch !== "[" && ch !== "{") {
      literal.lastIndex = at;
      const token = literal.exec(value);
      if (!token) fail("올바른 JSON 값을 입력하세요.");
      emit(token[0]);
      at = literal.lastIndex;
      return;
    }
    if (depth >= maxDepth) fail("중첩 깊이는 " + maxDepth + "단계까지 허용됩니다.");
    const end = ch === "[" ? "]" : "}";
    emit(ch);
    at++;
    skipSpace();
    if (value[at] !== end) {
      const indent = mode === "pretty" ? "\n" + "  ".repeat(depth + 1) : "";
      while (true) {
        if (indent) emit(indent);
        if (ch === "{") {
          if (value[at] !== '"') fail("키 이름을 큰따옴표로 감싸세요.");
          readString();
          skipSpace();
          if (value[at] !== ":") fail("키 이름 뒤에 콜론이 필요합니다.");
          emit(mode === "pretty" ? ": " : ":");
          at++;
        }
        read(depth + 1);
        skipSpace();
        if (value[at] === end) break;
        if (value[at] !== ",") fail("쉼표나 닫는 괄호(" + end + ")가 필요합니다.");
        emit(",");
        at++;
        skipSpace();
      }
      if (indent) emit(indent.slice(0, -2));
    }
    emit(end);
    at++;
  }

  const invalid = value.search(/[\uD800-\uDFFF]/u);
  if (invalid >= 0) {
    at = invalid;
    fail("UTF-8로 저장할 수 없는 문자를 확인하세요.");
  }
  read(0);
  skipSpace();
  if (at !== value.length) fail("값 뒤에 불필요한 문자가 있습니다.");
  return mode === "check" ? value : parts.join("");
}
