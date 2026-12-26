export type TerminalFilterRequest = { text: string; pattern: string; caseSensitive: boolean };
export type TerminalFilterResult = {
  total: number;
  matched: number;
  lines: { number: number; text: string; start: number; end: number; before: boolean; after: boolean }[];
};

// Only these deliberately authored errors may be shown by the worker.
export class TerminalFilterError extends Error {}

const maxLines = 200;
const previewLength = 512;
export const maxFilterTextLength = 8 * 1024 * 1024;
export const maxFilterPatternLength = 512;

function splitsPair(text: string, offset: number): boolean {
  const left = text.charCodeAt(offset - 1);
  const right = text.charCodeAt(offset);
  return left >= 0xd800 && left <= 0xdbff && right >= 0xdc00 && right <= 0xdfff;
}

function preview(line: string, number: number, match: RegExpExecArray) {
  // Center short hits and retain the beginning of hits wider than the preview.
  const context = Math.max(0, Math.floor((previewLength - match[0].length) / 2));
  let from = Math.max(0, Math.min(match.index - context, line.length - previewLength));
  let to = Math.min(line.length, from + previewLength);
  if (splitsPair(line, from)) from++;
  if (splitsPair(line, to)) to--;
  return {
    number, text: line.slice(from, to),
    start: match.index - from, end: Math.min(to, match.index + match[0].length) - from,
    before: from > 0, after: to < line.length,
  };
}

export function filterTerminalLines(request: TerminalFilterRequest): TerminalFilterResult {
  if (typeof request?.text !== "string" || typeof request.pattern !== "string" || typeof request.caseSensitive !== "boolean") {
    throw new TerminalFilterError("터미널 필터 입력이 올바르지 않습니다.");
  }
  const { text, pattern, caseSensitive } = request;
  if (!pattern) throw new TerminalFilterError("정규식을 입력하세요.");
  if (pattern.length > maxFilterPatternLength) throw new TerminalFilterError("정규식은 512자까지 입력할 수 있습니다.");
  if (text.length > maxFilterTextLength) throw new TerminalFilterError("터미널 출력은 8,388,608자까지 필터링할 수 있습니다.");
  let expression: RegExp;
  try {
    expression = new RegExp(pattern, caseSensitive ? "u" : "iu");
  } catch {
    throw new TerminalFilterError("정규식이 올바르지 않습니다.");
  }

  const result: TerminalFilterResult = { total: 0, matched: 0, lines: [] };
  // Scan in place so a snapshot of mostly blank lines does not allocate millions of strings.
  let offset = 0;
  while (offset < text.length) {
    const lf = text.indexOf("\n", offset);
    const end = lf < 0 ? text.length : lf;
    const line = text.slice(offset, lf > offset && text[lf - 1] === "\r" ? lf - 1 : end);
    offset = end + 1;
    result.total++;
    if (result.lines.length === maxLines) {
      if (expression.test(line)) result.matched++;
      continue;
    }
    const match = expression.exec(line);
    if (!match) continue;
    result.matched++;
    result.lines.push(preview(line, result.total, match));
  }
  return result;
}
