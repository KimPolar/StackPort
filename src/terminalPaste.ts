export type TerminalPasteReview = {
  lines: number;
  bytes: number;
  multiline: boolean;
  sensitive: boolean;
  production: boolean;
  controls: boolean;
};

// Match a named assignment or option, not a mention such as "grep password".
const secretName = [
  /(?:pg|db|mysql|user|admin)?(?:pass(?:word|wd|phrase)?|pwd)/,
  /(?:(?:app|api|client|auth|jwt|consumer)[ _-]?)?secret(?:[ _-]?(?:key|value))?/,
  /(?:api|private|access|secret[ _-]?access|signing|encryption|auth)[ _-]?key(?:[ _-]?id)?/,
  /(?:(?:access|refresh|auth|session|api|id|bearer|personal[ _-]?access)[ _-]?)?token/,
  /authorization|rediscli_auth/,
  /비밀[ _-]?(?:번호|키|값)|비번|패스워드|암호(?:화?[ _-]?키)?|개인[ _-]?키|토큰/,
  /(?:api|인증|접근|액세스|엑세스|접속)[ _-]?(?:키|토큰)/,
].map(pattern => pattern.source).join("|");

const secretPatterns = [
  new RegExp(String.raw`(?:^|[^a-z0-9])(?:${secretName})["']?[ \t]*[:=][ \t]*\S`, "i"),
  new RegExp(String.raw`(?:^|\s)--?(?:${secretName})[ \t]+\S`, "i"),
  /\bbearer[ \t]+\S/i,
  /-----BEGIN (?:[A-Z0-9]+ ){0,3}PRIVATE KEY(?: BLOCK)?-----|PuTTY-User-Key-File-\d+:/i,
  /:\/\/[^\s/:@?#]*:[^\s/@?#]+@/,
  /(?:^|\s)(?:-u|--user)(?:[ \t]+|=)["']?[^\s:'"]+:[^\s'"]+/,
  /\b(?:password|identified[ \t]+by)[ \t]+['"][^\s'"]/i,
];

export function reviewTerminalPaste(text: string, production: boolean, sensitiveInput = false, confirmEveryPaste = false): TerminalPasteReview | null {
  if (!text) return null;
  // Count trailing empty lines too. Even the final newline can submit a command.
  let lines = 1;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code === 13 && text.charCodeAt(i + 1) === 10) i++;
    if (code === 13 || code === 10 || code === 0x2028 || code === 0x2029) lines++;
  }
  const multiline = lines > 1;
  const controls = /[\x00-\x09\x0b\x0c\x0e-\x1f\x7f-\x9f\p{Bidi_Control}]/u.test(text);
  const sensitive = sensitiveInput || secretPatterns.some(pattern => pattern.test(text));
  // A successful test can retain the entire clipboard in legacy RegExp.input.
  if (controls || sensitive) /(?:)/.test("");
  if (!confirmEveryPaste && !multiline && !sensitive && !production && !controls) return null;
  return { lines, bytes: new TextEncoder().encode(text).byteLength, multiline, sensitive, production, controls };
}
