// A raw history entry includes comments, quoted identifiers and failed SQL.
// Inspect the entire submitted range, including text beyond the masked preview.
// Returning only a boolean avoids retaining a matching fragment or its offset.
const sensitive = [
  /pass[ _-]?(?:word|wd|phrase|code)|credential|secret|token|session[ _-]?id/i,
  /(?:api|access|account|private|signing|encryption|auth|shared[ _-]?access)[\s_-]*key/i,
  /(?:^|[^a-z0-9])(?:pw|pwd|jwt|otp|totp|pin|rediscli_auth|pgpassfile|mysql_pwd)(?![a-z0-9])/i,
  /(?:^|[^a-z0-9])(?:pass|auth|sig|signature|sas|cookie|authorization)["'\\\x60\]]*\s*[:=]/i,
  /비밀[ _-]?(?:번호|키|값)|비번|암호|패스워드|패스코드|토큰|(?:인증|접근|액세스|엑세스|보안|개인|api)[ _-]?(?:키|번호|코드)/i,

  // IDENTIFIED BY / WITH / VIA can have comments or plugin names between
  // keywords. Do not depend on successfully parsing a particular dialect.
  /\b(?:identified|sp_addlogin|sp_addlinkedsrvlogin|sp_addcredential|sp_addapprole|sp_setapprole)\b/i,
  /\bbearer\s+\S|\bbasic\s+[a-z0-9+/]{12,}/i,
  /PuTTY-User-Key-File-\d+:/i,
  /:\/\/[^\s/?#@'"]*@|jdbc:oracle:thin:[^@\s:'"]+@|\bconn(?:ect)?\s+[\w$#]+\/\S/i,
  /(?:^|[?&])(?:key|code|ticket|assertion|session)=\S/i,
  /(?:^|[^\w-])eyJ[\w-]+\.[\w-]+\.[\w-]+/,
  /\b(?:gh[pousr]_|github_pat_|glpat-|xox[baprs]-|sk[-_]|rk_live_|whsec_|npm_|pypi-|hf_|SG\.|AKIA|ASIA|AIza|ya29\.)[\w-]{10,}/,
  // Invisible formatting characters can split a credential label.
  /[\p{Cf}\p{Cs}\u0000\ufffd]/u,
];

export function hasSqlHistorySecret(sql: string): boolean {
  try {
    if (sensitive.some(pattern => pattern.test(sql))) return true;
    // SQLCipher accepts PRAGMA [schema.]key, PRAGMA rekey and ATTACH … KEY.
    // Ordinary PRIMARY KEY and FOREIGN KEY clauses alone are not sensitive.
    return /\b(?:pragma|attach)\b/i.test(sql) && /\b(?:hex|text)?(?:re)?key\b/i.test(sql);
  } finally {
    // Legacy RegExp statics otherwise keep the last matching input alive.
    /(?:)/.test("");
  }
}
