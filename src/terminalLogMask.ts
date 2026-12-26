import { redactHistoryCommand } from "./terminalHistory";

// One state machine per tab. Keep only the block type and a pending prompt flag,
// never the line, a regex match, or a hash of excluded output.
const beginKey = /-{3,5} *BEGIN +(?:[A-Z0-9-]+ +){0,4}PRIVATE KEY(?: BLOCK)? *-{3,5}/i;
const endKey = /-{3,5} *END +(?:[A-Z0-9-]+ +){0,4}PRIVATE KEY(?: BLOCK)? *-{3,5}/i;
const puttyHeader = /PuTTY-User-Key-File-\d+:/i;
const puttyFooter = /Private-(?:MAC|Hash):/i;
const askSecret = /(?:password|passphrase|passcode|secret|token|otp|pin|비번|비밀번호|암호|토큰|인증[ _-]?번호)[^:=]{0,96}[:=] *$/i;
const utf8 = new TextEncoder();

// Echoes from remote shells can arrive after the input event. Also exclude
// recognizable prompts when recording starts from an existing session.
const prompts = [
  /^(?:\[[^\]]{1,128}\]: +)?(?:PS(?: [^>]*)?>|(?:[a-z]:[\\/]|\\\\)[^>]*>)/i,
  /^(?:\([^()]{1,80}\) +)?(?:[^\s@]+@[^\r\n#$%>]*|\[[^\]]{1,128}\]|[\w.-]*sh(?:-[\d.]+)?|[~/][^#$%>]*)?[#$%](?: |$)/i,
  /^(?:>{1,3}|(?:mysql|sqlite|SQL|MariaDB[^>]*|mongosh)>|[\w.-]+[=-][#>])(?: |$)/i,
];

const sensitiveOutput = [
  /\b(?:passcode|one[ _-]?time[ _-]?code|recovery[ _-]?code|connection[ _-]?string)\b/i,
  /\bBasic +(?=[a-zA-Z0-9+/]*[A-Z0-9+/=])[a-zA-Z0-9+/]{6,}={0,2}(?: |$)/,
  /패스코드|인증[ _-]?(?:코드|번호)|주민[ _-]?(?:등록[ _-]?)?번호|계좌[ _-]?번호|카드[ _-]?번호/,
  /(?:^|[?&# ])(?:key|ticket|assertion|session|access|auth|pin|otp|user(?:name)?|email) *[:=] *\S|[?&#]code=/i,
  /(?:^| )\S{0,256}\?[^\s#]*[=%]/,
  /(?:^|[^\w])(?:sk_live_|rk_live_|whsec_|npm_|pypi-|hf_|SG\.|AIza|AKIA|ASIA)[a-z0-9._-]{6,}/i,
  /\b(?:\d{4}[- ]?){3}\d{4}\b|\b\d{3}-\d{2}-\d{4}\b/,
  /\b(?:0|82[- ]?)1[016789][- .]?\d{3,4}[- .]?\d{4}\b/,
  /\b\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])[- ]?[1-8]\d{6}\b/,
];
const email = /[\w.+%-]{1,64}@[a-z0-9][a-z0-9.-]{0,252}\.[a-z]{2,63}\b/i;
const query = /\b(?:select|insert|values|update|delete|where|having|exec(?:ute)?|call|merge|replace|returning)\b/i;
const literal = /['"]|\$\w*\$|\b\d/;

export function createTerminalLogMask() {
  let block: "pem" | "putty" | null = null;
  let pendingValue = false;
  return (line: string): string | null => {
    try {
      if (line.length > 4095) return null;
      const text = line.replace(/\t/g, " ").replace(/^ +/, "");
      if (!text) return null;
      if (beginKey.test(text)) block = "pem";
      else if (puttyHeader.test(text)) block = "putty";
      if (block) {
        if (block === "pem" ? endKey.test(text) : puttyFooter.test(text)) block = null;
        pendingValue = false;
        return null;
      }
      const afterPrompt = pendingValue;
      pendingValue = askSecret.test(text);
      if (afterPrompt || pendingValue || endKey.test(text) || puttyFooter.test(text)) return null;
      if (prompts.some(pattern => pattern.test(text)) || sensitiveOutput.some(pattern => pattern.test(text)) ||
          (query.test(text) && literal.test(text)) ||
          (text.includes("@") && email.test(text))) return null;

      // Reuse the command policy for key names, CLI switches, SQL, opaque tokens,
      // hidden characters and the 4,095-byte UTF-8 limit. Preserve indentation.
      if (text.length !== line.length && utf8.encode(line).length > 4095) return null;
      return redactHistoryCommand(text, false) ? line : null;
    } finally {
      /(?:)/.test("");
    }
  };
}
