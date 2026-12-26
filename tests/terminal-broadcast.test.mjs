import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";

const hooks = registerHooks({ resolve(specifier, context, next) {
  return next(specifier === "./terminalHistory" && context.parentURL?.endsWith("/src/terminalBroadcast.ts")
    ? "./terminalHistory.ts" : specifier, context);
} });
const { prepareBroadcast, privilegedEndpoint, sendBroadcast } = await import("../src/terminalBroadcast.ts");
hooks.deregister();

function target(id, change = {}) {
  return {
    id, label: "SSH " + id, endpoint: "tester@" + id + ":22", environment: "DEV", encoding: "UTF-8",
    privileged: false, available: true, ...change,
  };
}

const ids = ["a", "b"];
const live = [target("a"), target("b")];

function mockPorts(targets = live) {
  const sends = [];
  const ports = new Map(targets.map(({ id }) => [id, {
    check: () => null,
    send: async value => { sends.push([id, value]); },
  }]));
  return { sends, ports };
}

function rejected(action) {
  assert.throws(action, error => {
    assert.ok(error instanceof Error);
    assert.match(error.message, /[가-힣]/);
    assert.doesNotMatch(error.message, /DO_NOT_ECHO/);
    return true;
  });
}

function allSkipped(results, expected = ids) {
  assert.deepEqual(results.map(row => row.id), expected);
  for (const result of results) {
    assert.equal(result.status, "skipped");
    assert.match(result.message, /[가-힣]/);
    assert.doesNotMatch(result.message, /DO_NOT_ECHO/);
  }
}

test("privileged accounts match the SSH user exactly, including IPv6 and Windows domains", () => {
  for (const endpoint of [
    "root@host", "ROOT@[::1]:2222", "Administrator@host:22", "DOMAIN\\aDministrator@host", ".\\Administrator@host",
  ]) assert.equal(privilegedEndpoint(endpoint), true);
  for (const endpoint of [
    "", "root", "root@", "rootkit@host", "user@root:22", "notroot@host", "admin@host", "Administrator2@host",
    "DOMAIN\\service@administrator:22", "foo\\bar\\root@host", "root@user@host", "PowerShell",
  ]) assert.equal(privilegedEndpoint(endpoint), false);
});

test("review requires two distinct available tab IDs with unambiguous targets", () => {
  for (const selected of [[], ["a"], ["a", "a"], ["a", "unknown"], [, "a"]]) {
    rejected(() => prepareBroadcast(live, selected, "echo DO_NOT_ECHO", false));
  }
  rejected(() => prepareBroadcast([...live, target("a")], ids, "echo DO_NOT_ECHO", false));
  rejected(() => prepareBroadcast([live[0], target("b", { available: false })], ids, "echo DO_NOT_ECHO", false));
  rejected(() => prepareBroadcast(live, ids, "echo DO_NOT_ECHO", "false"));
});

test("review freezes the exact tab selection and original input, ignoring unrelated tabs", () => {
  const targets = [target("a"), target("b", { endpoint: "tester@a:22" }), target("c", { environment: "PROD", privileged: true })];
  const selected = ["b", "a"];
  const text = "  echo 한글  ";
  const plan = prepareBroadcast(targets, selected, text, false);
  targets[0].environment = "PROD";
  selected.reverse();
  assert.ok(Object.isFrozen(plan) && Object.isFrozen(plan.targets) && Object.isFrozen(plan.targets[0]));
  assert.deepEqual(plan.targets.map(t => t.id), ["b", "a"]);
  assert.equal(plan.targets[1].environment, "DEV");
  assert.equal(plan.text, text);
  assert.equal(plan.production, false);
  assert.equal(plan.privileged, false);
});

test("only single-line, nonempty UTF-8 input up to 4095 bytes can be reviewed", () => {
  const limit = "한".repeat(1365);
  assert.equal(prepareBroadcast(live, ids, limit, true).text, limit);
  for (const text of [
    "", "  ", "\u00a0", "echo DO_NOT_ECHO\n", "a\rb", "x\r\n", "x\t", "x\0", "x\x1b[201~", "\x7f", "\x85",
    "x\u2028", "x\u2029", "x\u202e", "x\u2066", "x\u200e", "x\u061c", "\ud800", "\udfff", "\ufffd",
    limit + "x", " " + limit, "x".repeat(4096),
  ]) rejected(() => prepareBroadcast(live, ids, text, false));
});

test("credential patterns block even with leading whitespace, without echoing rejected input", () => {
  for (const text of [
    "   export PASSWORD=DO_NOT_ECHO", "curl -u user:DO_NOT_ECHO host", "  mysql -pDO_NOT_ECHO", "tool --api-key DO_NOT_ECHO",
    "비밀번호=DO_NOT_ECHO", "psql postgres://user:DO_NOT_ECHO@host/db", "Authorization: Bearer DO_NOT_ECHO",
    "SELECT 1; SELECT 'DO_NOT_ECHO'",
  ]) {
    assert.throws(() => prepareBroadcast(live, ids, text, false), error => {
      assert.match(error.message, /비밀값/);
      assert.doesNotMatch(error.message, /DO_NOT_ECHO/);
      return true;
    });
  }
  for (const text of ["pwd", "ssh -p 2222 admin@host", "cd '/자료 폴더'", "  hostname", "SELECT 1;"]) {
    assert.equal(prepareBroadcast(live, ids, text, false).text, text);
  }
});

test("confirmation is case-sensitive and PROD takes precedence over ADMIN", async () => {
  for (const [change, expected] of [
    [{}, ""], [{ privileged: true }, "ADMIN"], [{ endpoint: "root@server:22" }, "ADMIN"],
    [{ environment: "PROD" }, "PROD"], [{ environment: "PROD", endpoint: "DOM\\Administrator@host" }, "PROD"],
  ]) {
    const targets = [target("a", change), live[1]];
    const plan = prepareBroadcast(targets, ids, "echo DO_NOT_ECHO", false);
    const { ports, sends } = mockPorts();
    for (const wrong of ["", "ADMIN", "PROD", "prod", " ADMIN", "PROD "].filter(value => value !== expected)) {
      allSkipped(await sendBroadcast(plan, targets, ports, wrong));
      assert.equal(sends.length, 0);
    }
    const results = await sendBroadcast(plan, targets, ports, expected);
    assert.deepEqual(results.map(row => row.status), ["sent", "sent"]);
    assert.equal(sends.length, 2);
    assert.doesNotMatch(JSON.stringify(results), /DO_NOT_ECHO/);
  }
});

test("changed, closed, duplicated or unbound live tabs abort all sends and require fresh review", async () => {
  const changes = [
    { label: "renamed" }, { endpoint: "tester@other:22" }, { environment: "PROD" }, { privileged: true },
    { encoding: "Windows-949" }, { available: false },
  ];
  for (const changed of [[live[0]], [...live, target("b")], ...changes.map(change => [live[0], target("b", change)])]) {
    const plan = prepareBroadcast(live, ids, "echo DO_NOT_ECHO", true);
    const { sends, ports } = mockPorts();
    allSkipped(await sendBroadcast(plan, changed, ports, ""));
    allSkipped(await sendBroadcast(plan, live, ports, ""));
    assert.equal(sends.length, 0);
  }
  const { sends, ports } = mockPorts();
  ports.delete("b");
  allSkipped(await sendBroadcast(prepareBroadcast(live, ids, "pwd", false), live, ports, ""));
  assert.equal(sends.length, 0);
});

test("preflight shows a safe port explanation and never exposes thrown errors, command text or raw diagnostics", async () => {
  const reason = "전체 화면 프로그램이 열려 있습니다.";
  for (const [check, showReason] of [
    [() => reason, true], [() => { throw new Error("DO_NOT_ECHO"); }, false],
    [() => "DO_NOT_ECHO", false], [() => "명령 오류 echo DO_NOT_ECHO", false],
  ]) {
    const { sends, ports } = mockPorts();
    ports.get("b").check = check;
    const results = await sendBroadcast(prepareBroadcast(live, ids, "echo DO_NOT_ECHO", false), live, ports, "");
    allSkipped(results);
    assert.notEqual(results[0].message, reason);
    assert.equal(results[1].message === reason, showReason);
    assert.equal(sends.length, 0);
  }
});

test("all checks finish before parallel sends, with exactly one optional CR and no repeated plan", async () => {
  for (const submit of [true, false]) {
    const text = "  echo 내용  ";
    const plan = prepareBroadcast(live, ["b", "a"], text, submit);
    const events = [];
    let finish;
    const waiting = new Promise(resolve => { finish = resolve; });
    const ports = new Map(ids.map(id => [id, {
      check() { events.push(["check", id]); return null; },
      async send(value) { events.push(["send", id, value]); await waiting; },
    }]));
    const first = sendBroadcast(plan, live, ports, "");
    const value = text + (submit ? "\r" : "");
    assert.deepEqual(events, [["check", "b"], ["check", "a"], ["send", "b", value], ["send", "a", value]]);
    allSkipped(await sendBroadcast(plan, live, ports, ""), ["b", "a"]);
    finish();
    assert.deepEqual((await first).map(row => [row.id, row.status]), [["b", "sent"], ["a", "sent"]]);
    allSkipped(await sendBroadcast(plan, live, ports, ""), ["b", "a"]);
    assert.equal(events.length, 4);
  }
});

test("synchronous and asynchronous failures preserve peer results, never retry and never leak input", async () => {
  const targets = [...live, target("c")];
  const { sends, ports } = mockPorts(targets);
  const plan = prepareBroadcast(targets, ["a", "b", "c"], "echo DO_NOT_ECHO", true);
  ports.get("a").send = value => { sends.push(["a", value]); throw new Error(value); };
  ports.get("b").send = async value => { sends.push(["b", value]); throw "DO_NOT_ECHO"; };
  const results = await sendBroadcast(plan, targets, ports, "");
  assert.deepEqual(results.map(row => row.status), ["failed", "failed", "sent"]);
  assert.match(results[2].message, /입력.*전송/);
  assert.doesNotMatch(JSON.stringify(results), /DO_NOT_ECHO|실행 완료/);
  allSkipped(await sendBroadcast(plan, targets, ports, ""), ["a", "b", "c"]);
  assert.deepEqual(sends.map(([id]) => id), ["a", "b", "c"]);
});

test("a lossy codec, failed validation or a changed prompt while checking stops every write", async () => {
  const targets = [live[0], target("b", { encoding: "Windows-1252" })];
  for (const mode of ["unsupported", "error", "stale", "missing", "ok"]) {
    const { sends, ports } = mockPorts(targets);
    const plan = prepareBroadcast(targets, ids, "echo 한글", true);
    const validated = [];
    if (mode !== "missing") ports.get("b").canEncode = async value => {
      validated.push(value);
      await Promise.resolve();
      if (mode === "error") throw new Error("DO_NOT_ECHO");
      if (mode === "stale") ports.get("a").check = () => "대기 중입니다.";
      return mode !== "unsupported";
    };
    const results = await sendBroadcast(plan, targets, ports, "");
    assert.deepEqual(validated, mode === "missing" ? [] : ["echo 한글\r"]);
    if (mode === "ok") {
      assert.equal(sends.length, 2);
      assert.ok(results.every(result => result.status === "sent"));
    } else {
      allSkipped(results);
      assert.equal(sends.length, 0);
      if (mode === "unsupported") assert.match(results[1].message, /표현할 수 없는 문자/);
    }
  }
});

test("a copied plan cannot bypass the reviewed command or escalation flags", async () => {
  const targets = [target("a", { environment: "PROD" }), live[1]];
  const { sends, ports } = mockPorts();
  const plan = prepareBroadcast(targets, ids, "hostname", false);
  const copy = { ...plan, text: "echo DO_NOT_ECHO", production: false };
  allSkipped(await sendBroadcast(copy, targets, ports, ""));
  assert.equal(sends.length, 0);
});
