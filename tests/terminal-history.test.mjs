import assert from "node:assert/strict";
import { test } from "node:test";
import {
  filterHistory, historyScopeKey, redactHistoryCommand, TerminalHistoryStore,
} from "../src/terminalHistory.ts";

test("local shells have independent histories and direct SSH never shares across sessions", () => {
  const local = { kind: "local", shell: "cmd" };
  const direct = { kind: "direct_ssh", target: { host: "private.example", username: "admin" } };
  const cmd = historyScopeKey(local, "tab1");
  assert.equal(cmd, historyScopeKey(local, "tab2"));
  assert.notEqual(cmd, historyScopeKey({ ...local, shell: "powershell" }, "tab1"));
  assert.notEqual(cmd, historyScopeKey(direct, "tab1"));
  assert.notEqual(historyScopeKey(direct, "tab1"), historyScopeKey(direct, "tab2"));
  assert.doesNotMatch(historyScopeKey(direct, "tab1"), /private|admin/);
});

test("saved and routed SSH share only the same project, profile and revision", () => {
  const launch = { kind: "saved_ssh", projectId: "abc:def", profileId: "ghi", revision: 2, name: "private server" };
  const key = historyScopeKey(launch, "tab1");
  assert.equal(key, historyScopeKey({ ...launch, kind: "routed_ssh", hops: ["jump"] }, "tab2"));
  assert.doesNotMatch(key, /private|jump|tab1/);
  for (const change of [
    { revision: 3 }, { projectId: "other" }, { profileId: "other" }, { projectId: "abc", profileId: "def:ghi" },
  ]) assert.notEqual(key, historyScopeKey({ ...launch, ...change }, "tab1"));
});

test("simple commands remain reusable, including Korean, quoted paths, ports and non-SQL shell commands", () => {
  for (const command of [
    "pwd", "git status --short", "git log --oneline -n 10", "echo 한글", "cd '/자료/1차 백업'", "dir C:\\Temp",
    "ssh -p 22 test@host", "mkdir -p ~/logs", "curl https://example.test/health", "Get-Process | Select-Object Name",
    "where python", "copy a.txt b.txt", "docker exec web ls", "echo 상태  ",
  ]) assert.equal(redactHistoryCommand(command, false), command);
  assert.equal(redactHistoryCommand("echo otherwise-ordinary", true), null);
});

test("invalid, hidden, multiline and excessive commands are omitted even when explicitly sensitive", () => {
  for (const command of [
    "", " ", "  echo hidden", "\u00a0echo hidden", "echo\r", "a\nb", "a\r\nb", "a\tb", "a\x1b[0m", "a\0b",
    "a\x7f", "a\x85", "a\u2028", "a\u2029", "a\u202e", "a\u2066", "a\u200b", "a\ud800", "a\udfff", "a\ufffd",
    "x".repeat(4096), "한".repeat(1365) + "x", "x".repeat(1024 * 1024),
  ]) {
    assert.equal(redactHistoryCommand(command, false), undefined);
    assert.equal(redactHistoryCommand(command, true), undefined);
  }
  for (const command of ["x".repeat(4095), "한".repeat(1365)]) {
    assert.equal(redactHistoryCommand(command, false), command);
  }
});

test("credential assignments, CLI arguments, auth utilities and Korean secret labels hide the entire command", () => {
  for (const command of [
    "export PGPASSWORD=demo", "set MYSQL_PWD=demo", "$env:CLIENT_SECRET='demo'", "tool --api-key demo",
    "env ACCESS_TOKEN=demo git pull", "AWS_ACCESS_KEY_ID=demo", "dbPassword=demo", "REDISCLI_AUTH=demo",
    "tool --pass demo", "cmdkey /generic:host /user:admin /pass:demo", "sshpass -pdemo ssh host",
    "net user admin demo", "docker login -u admin -p demo", "ConvertTo-SecureString demo -AsPlainText -Force",
    "mysql -uroot -pdemo", "mariadb -p demo", "sqlcmd -S host -Pdemo", "redis-cli -a demo ping",
    "mongosh -p demo", "AUTH admin demo", "sqlplus scott/demo@host", "jdbc:oracle:thin:scott/demo@host",
    "connect 'Server=host;User ID=root;Pwd=demo'", "tool 비밀번호=예시", "암호: 예시", "API 키=예시",
    "인증 토큰=예시", "개인 키: 예시", "인증번호=123456", "echo OTP=123456",
  ]) assert.equal(redactHistoryCommand(command, false), null);
});

test("mask archive passwords and sudo stdin while preserving unrelated short switches", () => {
  const store = new TerminalHistoryStore();
  store.setEnabled("a", true);
  for (const command of [
    "zip -P PRIVATE file.zip src", "/usr/bin/zip -rPPRIVATE file.zip src",
    "unzip '-PPRIVATE' file.zip", "7z a file.7z -pPRIVATE src", "7za x -p'PRIVATE' file.7z",
    '"C:\\Program Files\\7-Zip\\7z.exe" x "-pPRIVATE" file.7z', "7zz x file.7z -pPRIVATE",
    "echo PRIVATE | sudo -S whoami", "printf PRIVATE|/usr/bin/sudo -u user -kS id",
    "sudo --stdin whoami <<< 'PRIVATE'", "echo PRIVATE | sudo -S -v",
  ]) {
    assert.equal(redactHistoryCommand(command, false), null);
    assert.equal(RegExp.input, "");
    store.record("a", "tab", command, false);
  }
  assert.ok(store.get("a").entries.every(entry => entry.command === null));
  assert.doesNotMatch(JSON.stringify(store.get("a")), /PRIVATE/);
  for (const command of [
    "unzip -p file.zip readme", "ssh -p 22 user@host", "scp -P 2222 file.zip user@host:/tmp",
    "sudo -s", "sudo journalctl -S today", "7z a backup.7z /projects/source",
    "7z l backup.7z && mkdir -p logs", "zip a.zip readme && scp -P 2222 a.zip user@host:/tmp",
  ]) assert.equal(redactHistoryCommand(command, false), command);
});

test("URL, HTTP, key material and opaque token patterns are masked without retaining regex input", () => {
  for (const command of [
    "psql postgresql://user:demo@db:5432/shop", "redis://:demo@cache", "git clone https://demo@host/repo",
    "curl https://api.example.test/login?code=demo", "curl -u user:demo host", "curl -H 'X-Custom: demo' host",
    "curl --data-raw '{\"name\":\"demo\"}' host", "curl -b session=demo host", "Authorization: Basic demo",
    "Invoke-WebRequest host -Headers @{ Other = 'demo' }", "Bearer demo", "Set-Cookie: user=demo",
    "-----BEGIN OPENSSH PRIVATE KEY-----", "PuTTY-User-Key-File-3: ssh-rsa", "echo ghp_example1234",
    "echo sk-example1234", "echo AKIAEXAMPLE1234567", "echo eyJdemo.demo.example", "echo " + "ab12".repeat(8),
    "echo " + "xYz12".repeat(8),
  ]) {
    const result = redactHistoryCommand(command, false);
    assert.equal(RegExp.input, "");
    assert.equal(RegExp.lastMatch, "");
    assert.equal(result, null);
  }
});

test("SQL and data client literals are withheld, including nested shell arguments", () => {
  for (const command of [
    "SELECT 'demo'", "select 123", "psql -c \"SELECT name FROM users WHERE id=7\"",
    "INSERT INTO users VALUES ('demo')", "sqlite3 demo.db \"update people set n='demo'\"",
    "UPDATE people AS p SET n='demo'", "INSERT IGNORE INTO items SELECT 'demo'",
    "DELETE FROM users WHERE name='demo'", "CALL log_event('demo')", "alter user scott identified by demo",
    "redis-cli HSET users name demo", "valkey-cli publish news demo",
  ]) assert.equal(redactHistoryCommand(command, false), null);
});

test("the store is opt-in, window-local and pause preserves the previous immutable snapshot", () => {
  const store = new TerminalHistoryStore();
  const empty = store.get("a");
  const events = [];
  const subscribe = store.subscribe;
  const unsubscribe = subscribe(() => events.push(store.get("a")));
  store.record("a", "s1", "echo ignored", false);
  store.setEnabled("a", false);
  assert.equal(store.get("a"), empty);
  assert.deepEqual(empty, { enabled: false, entries: [] });
  assert.equal(events.length, 0);
  store.setEnabled("a", true);
  store.setEnabled("a", true);
  store.record("a", "s1", " ignored", false);
  assert.equal(events.length, 1);
  store.record("a", "s1", "echo first", false);
  const active = store.get("a");
  assert.equal(active, events[1]);
  assert.ok(Object.isFrozen(active) && Object.isFrozen(active.entries) && Object.isFrozen(active.entries[0]));
  assert.ok(Number.isFinite(active.entries[0].time));
  assert.equal(new TerminalHistoryStore().get("a").entries.length, 0);
  store.setEnabled("a", false);
  store.record("a", "s1", "echo not recorded", false);
  assert.equal(store.get("a").entries, active.entries);
  assert.equal(store.get("a").enabled, false);
  assert.equal(events.length, 3);
  unsubscribe();
  store.setEnabled("a", true);
  store.record("a", "s2", "echo second", false);
  assert.equal(events.length, 3);
  assert.deepEqual(store.get("a").entries.map(e => e.command), ["echo second", "echo first"]);
  assert.equal(active.entries.length, 1);
});

test("subscriptions added during an update start with the next notification", () => {
  const store = new TerminalHistoryStore();
  let called = 0;
  const listener = () => { called++; };
  const unsubscribe = store.subscribe(() => {
    unsubscribe();
    store.subscribe(listener);
  });
  store.setEnabled("a", true);
  assert.equal(called, 0);
  store.record("a", "s", "echo ok", false);
  assert.equal(called, 1);
});

test("masked entries have no searchable content and filters preserve newest-first order", () => {
  const store = new TerminalHistoryStore();
  store.setEnabled("a", true);
  store.record("a", "s1", "echo First", false);
  store.record("a", "s1", "password=DO_NOT_RETAIN", false);
  store.record("a", "s2", "echo DO_NOT_RETAIN", true);
  store.record("a", "s2", "ECHO [한글]", false);
  const { entries } = store.get("a");
  assert.deepEqual(entries.map(e => e.command), ["ECHO [한글]", null, null, "echo First"]);
  assert.deepEqual(Object.keys(entries[1]).sort(), ["command", "id", "session", "time"]);
  assert.doesNotMatch(JSON.stringify(entries), /DO_NOT_RETAIN|password/);
  assert.equal(filterHistory(entries, "", "all", "s1"), entries);
  assert.deepEqual(filterHistory(entries, "  Echo ", "all", "s1"), [entries[0], entries[3]]);
  assert.deepEqual(filterHistory(entries, "[한글]", "reusable", "s1"), [entries[0]]);
  assert.deepEqual(filterHistory(entries, "", "session", "s1"), [entries[2], entries[3]]);
  assert.deepEqual(filterHistory(entries, "echo", "session", "s1"), [entries[3]]);
  assert.deepEqual(filterHistory(entries, "", "masked", "s1"), [entries[1], entries[2]]);
  assert.deepEqual(filterHistory(entries, "DO_NOT_RETAIN", "masked", "s1"), []);
});

test("individual deletion, scope clearing and forgetting a session cannot affect other scopes", () => {
  const store = new TerminalHistoryStore();
  for (const key of ["a", "b"]) {
    store.setEnabled(key, true);
    store.record(key, key, "echo repeated", false);
    store.record(key, key, "echo repeated", false);
  }
  const other = store.get("b");
  const [second, first] = store.get("a").entries;
  assert.ok(second.id > first.id);
  store.remove("a", other.entries[0].id);
  assert.equal(store.get("a").entries.length, 2);
  store.remove("a", first.id);
  assert.deepEqual(store.get("a").entries, [second]);
  store.clear("a");
  assert.deepEqual(store.get("a"), { enabled: true, entries: [] });
  store.record("a", "a", "echo again", false);
  store.forget("a");
  assert.deepEqual(store.get("a"), { enabled: false, entries: [] });
  assert.equal(store.get("b"), other);
});

test("evicts oldest entries per scope and across the window, including paused and masked history", () => {
  const store = new TerminalHistoryStore();
  for (const key of ["a", "b", "c", "d", "e"]) {
    store.setEnabled(key, true);
    for (let i = 0; i < 105; i++) store.record(key, key, "echo " + i, false);
    assert.equal(store.get(key).entries.length, 100);
  }
  assert.equal(store.get("a").entries.at(-1).command, "echo 5");
  store.setEnabled("a", false);
  store.setEnabled("f", true);
  store.record("f", "f", "masked", true);
  assert.equal(store.get("a").entries.length, 99);
  assert.equal(store.get("a").entries.at(-1).command, "echo 6");
  assert.equal(store.get("b").entries.length, 100);
  store.clear("b");
  store.record("f", "f", "echo ok", false);
  assert.equal(store.get("a").entries.length, 99);
});
