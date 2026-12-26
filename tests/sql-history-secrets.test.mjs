import assert from "node:assert/strict";
import { test } from "node:test";
import { hasSqlHistorySecret } from "../src/sqlHistorySecrets.ts";

test("recognizes credential changes even in incomplete, commented and multiline SQL", () => {
  for (const sql of [
    "ALTER ROLE example WITH Encrypted PassWord 'demo'",
    "CREATE LOGIN example WITH PASSWORD = N'demo",
    "ALTER USER example IDENTIFIED /* options */\n BY demo",
    "CREATE USER example IDENTIFIED WITH sample_plugin AS 'demo'",
    "EXEC dbo.sp_addlinkedsrvlogin 'server', 'false', NULL, 'name', 'demo'",
    "CREATE CREDENTIAL example WITH IDENTITY='demo'",
    "SET @api_key = 'sample'",
    "PRAGMA main.key = 'sample'",
    "PRAGMA [data].rekey('sample')",
    "ATTACH DATABASE 'file.db' AS db KEY 'sample'",
    "INSERT INTO info (name, passphrase) VALUES ('user', 'sample')",
    "SELECT 'sample' AS [accessToken]",
    "UPDATE t SET [pwd]='sample'",
    "SELECT 'sample' AS \"개인 키\"",
    "UPDATE users SET 비밀번호 = 'sample'",
    "SELECT 1; -- 인증 번호 1234",
    "/* 암호 = example */ SELECT 1",
    "SELECT 'pass\u200bword=sample'",
    "SELECT 'sample' AS clientSecret",
    "SELECT 'sample' AS session_id",
  ]) assert.equal(hasSqlHistorySecret(sql), true, sql);
});

test("recognizes embedded credentials and recognizable token families in comments or literals", () => {
  for (const text of [
    "postgresql://example:sample@database.invalid/demo",
    "jdbc:oracle:thin:example/sample@database.invalid:1521/demo",
    "connect example/sample@database.invalid",
    "Authorization: Bearer sample",
    "BASIC dGVzdDpkZW1v",
    "X-API-Key: example",
    '{"refresh_token":"sample"}',
    "https://example.invalid/a?b=42&sig=demo",
    "-----BEGIN OPENSSH PRIVATE KEY-----",
    "PuTTY-User-Key-File-3: example",
    "eyJtest.eyJdemo.example",
    "ghp_" + "a".repeat(16),
    "sk-" + "x".repeat(20),
    "AKIA" + "X".repeat(16),
  ]) {
    assert.equal(hasSqlHistorySecret("SELECT '" + text + "'"), true, text);
    assert.equal(hasSqlHistorySecret("SELECT 1; /* " + text + " */"), true, text);
  }
});

test("ordinary SQL with identifiers, bind markers, sample strings and references remains eligible", () => {
  for (const sql of [
    "SELECT 1, :value, $1, @name, '?'",
    "SELECT 'O''Brien', 3.14, '서울 👋', X'FF' AS example",
    "SELECT :fixture_parameter AS result, 'fixture-private-literal😀' AS label;",
    "SELECT 'https://example.invalid/a?offset=3&limit=2'",
    "CREATE TABLE task_management(id INTEGER PRIMARY KEY, parent INT REFERENCES task_management(id))",
    "SELECT account_id, task_description, passport FROM users WHERE id = 42",
    "PRAGMA table_info('users')",
    "SELECT '-----BEGIN PUBLIC KEY-----'",
    "SELECT 'role' FROM user_roles WHERE name = 'guest'",
    "SELECT * FROM people WHERE id = 1; -- 일반 메모",
  ]) assert.equal(hasSqlHistorySecret(sql), false, sql);
});

test("inspects the end of a long submission without retaining the last regex input", () => {
  const long = "-----BEGIN ".repeat(5600);
  assert.equal(hasSqlHistorySecret(long), false);
  assert.equal(hasSqlHistorySecret(long + " -- token: sample"), true);
  assert.equal(RegExp.input, "");
});
