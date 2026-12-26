import { editorSyntaxTokens, isSqliteKeyword, sqliteEditorTokens } from "./editorSyntax";
import type { SqlHistoryLanguage } from "./sqlHistory";

const maxMaskInput = 4096;
const maxPreview = 160;
const literalWords = new Set(["NULL", "TRUE", "FALSE", "UNKNOWN"]);
const visibleOperators = new Set(["(", ")", ".", ",", ";", "*", "=", "<", ">", "<=", ">=", "<>", "!=", "==", "+", "-", "/", "%", "||", "&", "|", "~", "<<", ">>", "->", "->>"]);

function sqlitePreview(input: string, clipped: boolean) {
  const parts: string[] = [];
  const truncated = () => [...parts, "…"].join(" ");
  let length = 0;
  let qualified = false;
  for (const token of sqliteEditorTokens(input)) {
    const { kind, text, end } = token;
    if (kind === "comment") {
      if (text.startsWith("/*") && text.includes("/*", 2)) return truncated();
      continue;
    }
    // The editor tolerates unfinished parameter suffixes. An embedded quote
    // or comment opener can otherwise expose words in the rest of the input.
    if (kind === "parameter" && text.includes("(") && (!text.endsWith(")") || /['"\x60\[]|--|\/\*/.test(text))) return truncated();
    if (kind === "identifier" && text.startsWith("[") && input[end] === "]") return truncated();
    const keyword = kind === "word" && !qualified && isSqliteKeyword(text) ? text.toUpperCase() : "";
    const part = keyword && !literalWords.has(keyword) && !(clipped && end === input.length) ? keyword
      : kind === "punctuation" && visibleOperators.has(text) ? text : "…";
    if (length + part.length > maxPreview) return truncated();
    parts.push(part);
    length += part.length + 1;
    qualified = text === ".";
  }
  return clipped || !parts.length ? truncated() : parts.join(" ");
}

export function maskHistorySql(sql: string, language: SqlHistoryLanguage = "sqlite") {
  const input = sql.slice(0, maxMaskInput);
  const clipped = input.length < sql.length;
  if (language === "sqlite") return sqlitePreview(input, clipped);

  // A trailing escape (including one at the preview limit) must not make
  // the highlighter skip the opening quote and tokenize the literal as SQL.
  const tokens = editorSyntaxTokens(input.endsWith("\\") ? input + " " : input, language) ?? [];
  const parts: string[] = [];
  let cursor = 0;
  let length = 0;
  let previous = 0;
  for (const token of tokens) {
    const text = input.slice(token.start, token.end);
    const gap = input.slice(previous, token.start);
    previous = token.end;
    // When the session's escape mode isn't known, later keywords may be
    // inside a different string. Don't guess which quotes end that string.
    if (language === "mysql" && token.kind === "string" && text.includes("\\" + text[0])) break;
    if (language === "postgres" && token.kind === "string" && text.startsWith("'") && text.endsWith("\\'")) break;
    if ((language === "mysql" || language === "oracle") && token.kind === "comment" &&
        text.startsWith("/*") && text.includes("/*", 2)) break;
    // A dollar delimiter adjacent to a name or number can be consumed by
    // the highlighter as part of that token, especially for incomplete SQL.
    if ((language === "postgres" || language === "snowflake") &&
        /\$(?:[^\s$]*)\$/.test(gap + (token.kind === "number" || token.kind === "parameter" ? text : ""))) break;
    if (token.kind !== "keyword" || !/^[A-Za-z_]+$/.test(text) || (clipped && token.end === input.length)) continue;
    if (/[@#$:]$|\.\s*$/.test(gap)) continue;
    const keyword = text.toUpperCase();
    if (literalWords.has(keyword)) continue;
    const part = input.slice(cursor, token.start).trim() ? "… " + keyword : keyword;
    if (length + part.length > maxPreview) break;
    parts.push(part);
    length += part.length + 1;
    cursor = token.end;
  }
  if (input.slice(cursor).trim() || clipped || !parts.length) parts.push("…");
  return parts.join(" ");
}
