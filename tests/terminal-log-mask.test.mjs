import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";

const hooks = registerHooks({ resolve(specifier, context, next) {
  if (context.parentURL?.endsWith("/src/terminalLogMask.ts") && specifier === "./terminalHistory") {
    return next(specifier + ".ts", context);
  }
  return next(specifier, context);
} });
const { createTerminalLogMask } = await import("../src/terminalLogMask.ts");
hooks.deregister();

function omit(line, mask = createTerminalLogMask()) {
  const result = mask(line);
  assert.equal(RegExp.input, "");
  assert.equal(RegExp.lastMatch, "");
  assert.equal(result, null, line);
}

test("timestamp logs preserve operational diagnostics, including indentation, Korean and ordinary URLs", () => {
  const mask = createTerminalLogMask();
  for (const line of [
    "  준비 완료 🚀  ", "\t[INFO] 4개 항목", "  at process.run (D:\\dev\\app.js:23:45)",
    "ERROR 503 on https://api.example.org/health", "2026-12-27T09:34:22.123Z WARN 3 retries",
    "exit code: 1", "Basic configuration loaded", "SSH connected on port 2222", "rate limit 100/s",
    "request-429", "127.0.0.1:3128", "Transferred 9242 bytes in 3.1 s", "한".repeat(1365),
  ]) assert.equal(mask(line), line);
});

test("omit credential-bearing output and account information as an entire line", () => {
  for (const text of [
    "DB_PASSWORD=sample", "  MYSQL_PWD=sample", "Authorization: Basic c2FtcGxlOnBhc3M=",
    "Basic c2FtcGxlOnBhc3M=", "Set-Cookie: SID=sample", "Bearer sample", "AUTH user sample",
    "node --api-key sample", "redis-cli -a sample ping", "7za a output -psample", "sshpass -psample",
    "postgres://demo:sample@host/shop", "https://server/redirect?code=sample", "/callback?k%65y=sample",
    "#code=sample", "access-token: sample", "X-Signature: sample", "  비밀번호\t:\t예시", "개인 키: 예시",
    "패스코드 123456", "인증코드 12345", "접근 키=sample", "카드 번호: 예시", "세션 토큰=예시",
    "ghp_example1234", "sk_live_example1234", "eyJdemo.demo.example", "npm_example1234", "AKIAEXAMPLE123",
    "abcDEF12".repeat(6), "abc12345".repeat(5),
  ]) omit(text);
});

test("omit obvious PII and SQL literals without capturing regex state", () => {
  for (const text of [
    "contact jane+dev@example.org", "010-1234-5678", "+82 10 1234 5678", "ID 900101-1234567",
    "4444 3333 2222 1111", "123-45-6789", "INSERT INTO tbl VALUES ('value')", "SELECT 'value'",
    "query: SELECT/*foo*/42", "where id=1", "returning 'value'", "call proc($tag$value$tag$)",
    "redis-cli HSET users name sample", "update users set data='sample'",
  ]) omit(text);
});

test("skip the complete PEM or PuTTY private block even when payload lines look harmless", () => {
  for (const [first, last] of [
    ["-----BEGIN OPENSSH PRIVATE KEY-----", "-----END OPENSSH PRIVATE KEY-----"],
    ["---- BEGIN SSH2 ENCRYPTED PRIVATE KEY ----", "---- END SSH2 ENCRYPTED PRIVATE KEY ----"],
    ["-----BEGIN PGP PRIVATE KEY BLOCK-----", "-----END PGP PRIVATE KEY BLOCK-----"],
    ["-----BEGIN PRIVATE KEY-----", "-----END PRIVATE KEY-----"],
    ["-----BEGIN RSA PRIVATE KEY-----", "-----END RSA PRIVATE KEY-----"],
    ["PuTTY-User-Key-File-3: ssh-rsa", "Private-MAC: sample"],
    ["PuTTY-User-Key-File-1: ssh-rsa", "Private-Hash: sample"],
  ]) {
    const mask = createTerminalLogMask();
    omit(first, mask);
    for (const part of ["Comment: sample", "dGVzdA==", "", "short", "Private-Lines: 3"]) omit(part, mask);
    assert.equal(createTerminalLogMask()("short"), "short");
    omit(last, mask);
    assert.equal(mask("done"), "done");
  }
});

test("exclude prompts, delayed echoes and the next nonempty value following a credential prompt", () => {
  for (const prompt of [
    "C:\\Users\\me>echo sample", "PS D:\\> whoami", "PS /home/dev> echo sample",
    "[remote]: PS C:\\> echo sample", "user@host:~$ echo sample", "[root@host app]# whoami",
    "(venv) user@host:/app$ echo sample", "bash-5.2$ test", "$ echo sample", "# whoami",
    "mysql> SHOW TABLES", "postgres=# command", "SQL> command", ">>> command", "sqlite> command",
  ]) omit(prompt);
  for (const prompt of ["[sudo] password for demo:", "인증번호:", "비밀번호 :", "Enter passphrase for key /demo:"]) {
    const mask = createTerminalLogMask();
    omit(prompt, mask);
    omit("", mask);
    omit("  arbitrary response", mask);
    assert.equal(mask("normal status"), "normal status");
  }
});

test("reject oversized, hidden or multiline output and clear regex state on every exit", () => {
  for (const text of [
    "x".repeat(1_000_000), "x".repeat(4096), " 한".repeat(1024), "\u200bhidden", "\uFEFFhidden",
    "a\u202eb", "a\nb", "\rmessage", "a\u0000b", "\ud800", "a\uFFFD", "", "  ",
  ]) omit(text);
});
