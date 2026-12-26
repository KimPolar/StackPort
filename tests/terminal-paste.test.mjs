import assert from "node:assert/strict";
import { test } from "node:test";
import { reviewTerminalPaste } from "../src/terminalPaste.ts";

function review(text, flags = {}) {
  const expected = {
    lines: 1, bytes: Buffer.byteLength(text), multiline: false, sensitive: false,
    production: false, controls: false, ...flags,
  };
  assert.deepEqual(reviewTerminalPaste(text, expected.production), expected);
}

test("ordinary commands, Korean text and credential names without values paste normally", () => {
  for (const text of [
    "", " ", "pwd", "ssh -p 22 admin@example.test", "mkdir -p ~/work", "git status --short",
    "echo 안녕하세요 👋", "cd '/자료/공개 키'", "한글 비밀번호 변경 안내", "검색어: 토큰 갱신",
    "grep password config.ini", "echo $API_KEY", "cat private_key.pub", "cat ~/.ssh/id_ed25519.pub",
    "git config --get credential.helper", "docker login --password-stdin", "echo -----BEGIN PUBLIC KEY-----",
    "curl https://example.test:8443/login", "psql postgres://user@localhost:5432/db",
    "echo token_count=20", "compass=north", "monkey=banana", "echo password=",
  ]) assert.equal(reviewTerminalPaste(text, false), null);
  assert.equal(reviewTerminalPaste("", true), null);
});

test("a single production command requires review with its UTF-8 byte count", () => {
  review("echo 한글 👋", { production: true });
});

test("always confirm adds plain one-line review without suppressing hazards or exposing the text", () => {
  assert.equal(reviewTerminalPaste("", false, false, true), null);
  const text = "echo 미리보기";
  assert.deepEqual(reviewTerminalPaste(text, false, false, true), {
    lines: 1, bytes: Buffer.byteLength(text), multiline: false, sensitive: false, production: false, controls: false,
  });
  for (const sample of ["echo hi\n", "TOKEN=test", "x\x1b", "id"]) {
    const production = sample === "id";
    const detected = reviewTerminalPaste(sample, production);
    assert.ok(detected);
    assert.deepEqual(reviewTerminalPaste(sample, production, false, true), detected);
  }
});

test("a sensitive snippet variable requires review even if the rendered text looks ordinary", () => {
  const text = "echo 'example'";
  assert.equal(reviewTerminalPaste(text, false), null);
  assert.deepEqual(reviewTerminalPaste(text, false, true), {
    lines: 1, bytes: Buffer.byteLength(text), multiline: false, sensitive: true,
    production: false, controls: false,
  });
});

test("line count includes a final submission, coalesces CRLF and preserves consecutive breaks", () => {
  for (const separator of ["\n", "\r", "\r\n", "\u2028", "\u2029"]) {
    review("whoami" + separator, { lines: 2, multiline: true });
  }
  review("\r\n", { lines: 2, multiline: true });
  review("a\r\nb\n\rc\r\r\n", { lines: 6, multiline: true });
});

test("C0, DEL, C1 and direction controls warn even without line breaks", () => {
  for (const [start, end] of [[0, 9], [11, 12], [14, 31], [127, 159], [0x202a, 0x202e], [0x2066, 0x2069]]) {
    for (let code = start; code <= end; code++) review("a" + String.fromCharCode(code) + "b", { controls: true });
  }
  for (const marker of ["\u061c", "\u200e", "\u200f", "\x1b[201~"]) review("echo " + marker, { controls: true });
});

test("assignments, CLI options, credentials in URLs and key headers require review without returning content", () => {
  for (const text of [
    "export DB_PASSWORD=demo", "set PGPASSWORD=demo", "$env:MYSQL_PWD = 'demo'", "--password demo",
    "mysql --password=demo", "cmd -Password 'demo'", "password: demo", "pwd=demo", "passphrase=demo",
    "REDISCLI_AUTH=demo", '{"apiKey":"demo"}', "x-api-key: demo", "api key = demo", "AWS_SECRET_ACCESS_KEY=demo",
    "clientSecret: demo", "export SECRET=demo", "SECRET_VALUE=demo", "secret_key = demo", "privateKey:demo",
    "access_token=demo", "accessToken : demo", "auth-token=demo", "tool --token demo", "tool --api-key demo",
    "curl -H 'Authorization: Basic demo' https://example.test", "Bearer demo", "curl -u name:demo example.test",
    "psql 'postgresql://user:demo@host/db'", "redis://:demo@localhost", "jdbc:mysql://user:d%40mo@host/db",
    "ALTER USER x IDENTIFIED BY 'demo'", "ALTER ROLE x PASSWORD 'demo'",
    "-----BEGIN PRIVATE KEY-----", "-----BEGIN RSA PRIVATE KEY-----", "-----BEGIN OPENSSH PRIVATE KEY-----",
    "-----BEGIN ENCRYPTED PRIVATE KEY-----", "-----BEGIN PGP PRIVATE KEY BLOCK-----", "PuTTY-User-Key-File-3: ssh-rsa",
    "비밀번호: 예시", "비밀 번호 = 예시", "비밀값=예시", "패스워드: 예시", "암호=예시",
    "API 키: 예시", "인증 토큰=예시", "액세스 토큰: 예시", "개인 키: 예시", "비밀 키=예시",
  ]) review(text, { sensitive: true });
});

test("combined warnings return only the six aggregate fields", () => {
  review("echo \x1b[31m\r\nTOKEN=demo\n", {
    lines: 3, production: true, multiline: true, controls: true, sensitive: true,
  });
});

test("a successful check does not retain clipboard content in legacy RegExp state", () => {
  for (const text of ["TOKEN=demo", "\x1b[31mdemo", "비밀번호: 예시\n"]) {
    reviewTerminalPaste(text, false);
    assert.equal(RegExp.input, "");
    assert.equal(RegExp.lastMatch, "");
  }
});

test("one MiB inputs do not hide late warnings or require a per-line split", () => {
  const size = 1024 * 1024;
  const suffix = " TOKEN=demo";
  review("a".repeat(size - suffix.length) + suffix, { sensitive: true });
  review("\r\n".repeat(size / 2), { lines: 1 + size / 2, multiline: true });
  assert.equal(reviewTerminalPaste("password=" + " ".repeat(size - 9), false), null);
  assert.equal(reviewTerminalPaste("db://u:" + "x".repeat(size - 7), false), null);
});
