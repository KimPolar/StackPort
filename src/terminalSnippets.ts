export type SnippetShell = "any" | "powershell" | "cmd" | "posix";
export type SnippetInput = { name: string; shell: SnippetShell; body: string };
export type TerminalSnippet = SnippetInput & { id: string; revision: number };
export type SnippetParameter = { name: string; defaultValue?: string; sensitive?: boolean };

const argumentError = "변수는 명령 뒤에 독립된 인자 또는 --name={{변수}} 형식으로 입력하세요. 따옴표나 이스케이프 안에는 넣을 수 없습니다.";
const secretError = "암호나 토큰으로 보이는 값은 저장할 수 없습니다. 기본값 없는 변수를 사용하세요.";
const sizeError = "명령과 변수 값은 UTF-8 기준 4,095바이트 이내로 입력하세요.";
const utf8 = new TextEncoder();

function singleLine(value: unknown): asserts value is string {
  if (typeof value === "string" && value.length > 4095) throw new Error(sizeError);
  if (typeof value !== "string" || !value.trim() || /[\p{Cc}\p{Cs}\p{Bidi_Control}\u2028\u2029\ufffd]/u.test(value)) {
    throw new Error("한 줄로 입력하세요. 공백만 있는 값, 제어 문자와 올바르지 않은 문자는 사용할 수 없습니다.");
  }
  if (utf8.encode(value).byteLength > 4095) throw new Error(sizeError);
}

// NUL marks a parameter in the syntax check. NUL itself cannot occur in input.
const secretLabel = [
  /(?:pg|db|mysql|user|admin)?(?:pass(?:word|wd|phrase)?|pwd|pw)/,
  /(?:(?:api|client|app|auth|jwt|consumer)[ _-]?)?secret(?:[ _-]?(?:key|value))?/,
  /(?:api|private|access|secret[ _-]?access|signing|encryption|auth)[ _-]?key(?:[ _-]?id)?/,
  /(?:(?:access|refresh|api|auth|session|id|bearer|personal[ _-]?access)[ _-]?)?token/,
  /authorization|bearer|rediscli_auth|비밀[ _-]?(?:번호|키|값)|비번|패스워드|암호(?:화?[ _-]?키)?|개인[ _-]?키|토큰/,
  /(?:api|인증|접근|액세스|엑세스|접속)[ _-]?(?:키|토큰)/,
].map(pattern => pattern.source).join("|");
const secretName = new RegExp(`(?:^|[^a-z0-9])(?:${secretLabel})$`, "i");
const secretPrefix = String.raw`(?:(?:^|[^a-z0-9])(?:${secretLabel})['"\\]* *[:=] *|(?:^| )['"]?--?(?:${secretLabel})['"]? +|\b(?:bearer|identified +by) +|\bpassword +['"])`;
const secretArgument = new RegExp(secretPrefix + "$", "i");
const secretLiteral = new RegExp(secretPrefix + String.raw`[^\s\0]`, "i");
const authorizationScheme = /\bauthorization *[:=] *(?:bearer|basic|token) +$/i;

function hasSecret(text: string): boolean {
  return secretLiteral.test(text)
    || /-----BEGIN (?:[A-Z0-9]+ ){0,3}PRIVATE KEY(?: BLOCK)?-----|PuTTY-User-Key-File-\d+:/i.test(text)
    || /:\/\/[^\s/:@?#]*:[^\s/@?#]+@/.test(text)
    || /(?:^| )(?:-u|--user)(?: +|=)["']?[^\s:'"]+:[^\s'"]+/.test(text)
    || /\b(?:gh[pousr]_|github_pat_|glpat-|sk-|xox[baprs]-)[a-zA-Z0-9_-]{16,}/.test(text);
}

function checkArguments(mask: string) {
  // Use the common, unambiguous subset of the three shells for templates.
  if (/[\x60^\u2018-\u201f]|\\[ '"]|\$[({]|--%/.test(mask)) throw new Error(argumentError);
  let quote = "";
  let start = 0;
  let hasCommand = false;
  for (let i = 0; i <= mask.length; i++) {
    const ch = mask[i] ?? " ";
    if (quote) {
      if (ch === quote) quote = "";
      else if (ch === "'" || ch === '"') throw new Error(argumentError);
    } else if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (" ;|&".includes(ch)) {
      const word = mask.slice(start, i);
      if (word.includes("\0") && (!hasCommand || ch !== " " || !/^(?:--[a-zA-Z0-9][a-zA-Z0-9._-]*=)?\0$/.test(word))) {
        throw new Error(argumentError);
      }
      hasCommand = ch === " " && (hasCommand || word.length > 0);
      start = i + 1;
    } else if ("()".includes(ch)) {
      throw new Error(argumentError);
    }
  }
  if (quote) throw new Error(argumentError);
}

function parseBody(body: string) {
  singleLine(body);
  const parameters = new Map<string, SnippetParameter>();
  const pieces: (string | SnippetParameter)[] = [];
  let mask = "";
  let cursor = 0;
  while (cursor < body.length) {
    const open = body.indexOf("{{", cursor);
    const literal = body.slice(cursor, open < 0 ? body.length : open);
    if (literal.includes("}}")) throw new Error("변수의 여는 괄호와 닫는 괄호를 확인하세요.");
    pieces.push(literal);
    mask += literal;
    if (open < 0) break;
    const close = body.indexOf("}}", open + 2);
    if (close < 0) throw new Error("변수의 닫는 괄호가 없습니다.");
    const spec = body.slice(open + 2, close);
    const equal = spec.indexOf("=");
    const name = equal < 0 ? spec : spec.slice(0, equal);
    const defaultValue = equal < 0 ? undefined : spec.slice(equal + 1);
    if (!/^[\p{L}_][\p{L}\p{M}\p{N}_-]*$/u.test(name) || Object.hasOwn(Object.prototype, name) || /[{}]/.test(spec)) {
      throw new Error("변수명은 글자나 밑줄로 시작하고 글자, 숫자, 밑줄, 하이픈만 사용할 수 있습니다.");
    }
    const previous = parameters.get(name);
    if (previous && previous.defaultValue !== defaultValue) throw new Error("같은 변수에는 같은 기본값을 지정하세요.");
    const parameter: SnippetParameter = previous ?? { name };
    // The scheme is public. Only the following argument is the credential.
    mask = mask.replace(authorizationScheme, "authorization: ");
    if (secretName.test(name) || secretArgument.test(mask) || /(?:^| )(?:-u|--user)(?: +|=)$/.test(mask)) parameter.sensitive = true;
    if (defaultValue !== undefined) {
      singleLine(defaultValue);
      if (parameter.sensitive || hasSecret(defaultValue)) throw new Error(secretError);
      parameter.defaultValue = defaultValue;
    }
    parameters.set(name, parameter);
    if (parameters.size > 16) throw new Error("변수는 최대 16개까지 지정할 수 있습니다.");
    pieces.push(parameter);
    mask += "\0";
    cursor = close + 2;
  }
  if (parameters.size) checkArguments(mask);
  if (hasSecret(mask)) throw new Error(secretError);
  return { parameters: [...parameters.values()], pieces };
}

export function snippetParameters(body: string): SnippetParameter[] {
  try {
    return parseBody(body).parameters;
  } finally {
    /(?:)/.test("");
  }
}

function field(value: unknown, key: string): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("스니펫 형식이 올바르지 않습니다.");
  const property = Object.getOwnPropertyDescriptor(value, key);
  if (property && !("value" in property)) throw new Error("스니펫 필드 형식이 올바르지 않습니다.");
  return property?.value;
}

function readInput(value: unknown) {
  const name = field(value, "name");
  const shell = field(value, "shell");
  const body = field(value, "body");
  singleLine(name);
  if ([...name.trim()].length > 80) throw new Error("스니펫 이름은 1~80자로 입력하세요.");
  if (hasSecret(name)) throw new Error(secretError);
  if (shell !== "any" && shell !== "powershell" && shell !== "cmd" && shell !== "posix") {
    throw new Error("스니펫에 사용할 셸을 선택하세요.");
  }
  if (typeof body !== "string") throw new Error("명령을 한 줄로 입력하세요.");
  const snippet: SnippetInput = { name: name.trim(), shell, body };
  return { snippet, ...parseBody(body) };
}

export function validateSnippet(value: unknown): SnippetInput {
  try {
    return readInput(value).snippet;
  } finally {
    /(?:)/.test("");
  }
}

function quoteArgument(value: string, shell: Exclude<SnippetShell, "any">): string {
  if (/^[\p{L}\p{M}\p{N}_./:+-]+$/u.test(value)) return value;
  if (shell === "posix") return "'" + value.replaceAll("'", "'\\''") + "'";
  if (shell === "powershell") return "'" + value.replace(/['\u2018-\u201b]/g, "$&$&") + "'";
  if (/[%!^"&|<>()]/.test(value)) throw new Error("CMD에서 확장되거나 명령으로 해석될 수 있는 문자는 사용할 수 없습니다.");
  if (/^[\p{L}\p{M}\p{N}_./:+\\-]+$/u.test(value)) return value;
  // Escape trailing backslashes before the closing quote for Windows argv parsing.
  return '"' + value.replace(/\\+$/, "$&$&") + '"';
}

export function renderSnippet(
  input: SnippetInput, values: Readonly<Record<string, string>>, shell: Exclude<SnippetShell, "any">,
): string {
  try {
    const { snippet, parameters, pieces } = readInput(input);
    if ((shell !== "posix" && shell !== "powershell" && shell !== "cmd") || (snippet.shell !== "any" && snippet.shell !== shell)) {
      throw new Error("현재 터미널과 스니펫의 셸이 다릅니다.");
    }
    const argumentsByName = new Map<string, string>();
    for (const parameter of parameters) {
      const supplied = field(values, parameter.name);
      const value = supplied === undefined ? parameter.defaultValue : supplied;
      if (value === undefined || value === "") throw new Error("값을 입력하지 않은 변수가 있습니다.");
      singleLine(value);
      argumentsByName.set(parameter.name, quoteArgument(value, shell));
    }
    let command = "";
    for (const piece of pieces) {
      command += typeof piece === "string" ? piece : argumentsByName.get(piece.name)!;
      if (command.length > 4095) throw new Error(sizeError);
    }
    singleLine(command);
    return command;
  } finally {
    // Clear the last input retained by legacy RegExp statics, including rejected values.
    /(?:)/.test("");
  }
}

export function exportSnippet(snippet: SnippetInput): string {
  return JSON.stringify({ version: 1, ...validateSnippet(snippet) }, null, 2);
}

export function importSnippet(json: string): SnippetInput {
  let value: unknown;
  try {
    if (typeof json !== "string") throw new Error();
    value = JSON.parse(json);
  } catch {
    throw new Error("스니펫 JSON 형식을 확인하세요.");
  }
  if (field(value, "version") !== 1) throw new Error("지원하지 않는 스니펫 형식 버전입니다.");
  return validateSnippet(value);
}
