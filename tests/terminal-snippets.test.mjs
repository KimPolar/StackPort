import assert from "node:assert/strict";
import { test } from "node:test";
import {
  exportSnippet, importSnippet, renderSnippet, snippetParameters, validateSnippet,
} from "../src/terminalSnippets.ts";

const input = (body, shell = "any") => ({ name: "서버 점검", shell, body });
const render = (body, values, shell = "posix") => renderSnippet(input(body), values, shell);

function rejects(action) {
  assert.throws(action, error => {
    assert.ok(error instanceof Error);
    assert.match(error.message, /[가-힣]/);
    assert.doesNotMatch(error.message, /DO_NOT_DISCLOSE/);
    return true;
  });
}

test("parameter order, repeated Korean names and defaults survive validation and rendering", () => {
  const body = "tool --host={{호스트}} --count={{개수=10}} {{경로_1=한글 자료}} {{호스트}}";
  assert.deepEqual(snippetParameters(body), [
    { name: "호스트" }, { name: "개수", defaultValue: "10" }, { name: "경로_1", defaultValue: "한글 자료" },
  ]);
  assert.equal(render(body, { 호스트: "db-01.example" }), "tool --host=db-01.example --count=10 '한글 자료' db-01.example");
  assert.equal(render(body, { 호스트: "테스트", 개수: "50", 경로_1: "/var/logs" }),
    "tool --host=테스트 --count=50 /var/logs 테스트");
  assert.equal(render("tool {{path=a=b c}}", {}), "tool 'a=b c'");
  assert.equal(render("  echo 고정 명령  ", {}), "  echo 고정 명령  ");
});

test("values are substituted once, with no replacement-string interpolation or trailing Enter", () => {
  const body = "tool {{name}} --target={{target}} {{name}}";
  assert.equal(render(body, { name: "{{target}} $& $1", target: "db-01" }),
    "tool '{{target}} $& $1' --target=db-01 '{{target}} $& $1'");
  for (const shell of ["posix", "powershell", "cmd"]) {
    assert.equal(render("tool --port={{p}} {{host}}", { p: "5432", host: "host-1" }, shell), "tool --port=5432 host-1");
  }
});

test("POSIX single-quote escapes apostrophes, expansions, globbing and separators as one argument", () => {
  const value = "O'Brien $HOME $(date) ; * ! \x60date\x60";
  assert.equal(render("tool --name={{name}}", { name: value }), "tool --name='O'\\''Brien $HOME $(date) ; * ! \x60date\x60'");
  assert.equal(render("grep 'ready now' {{file}} | head -n {{lines=5}}", { file: "a b" }),
    "grep 'ready now' 'a b' | head -n 5");
});

test("PowerShell doubles both straight and typographic single quotes and protects expressions", () => {
  const value = "O'Brien ‘a’ ‚b‛ $(Get-Date) $x; \x60n";
  assert.equal(render("Write-Output {{말}}", { 말: value }, "powershell"),
    "Write-Output 'O''Brien ‘‘a’’ ‚‚b‛‛ $(Get-Date) $x; \x60n'");
  assert.equal(render("tool --file={{path}}", { path: "C:\\업무 자료\\a.txt" }, "powershell"),
    "tool --file='C:\\업무 자료\\a.txt'");
});

test("CMD quotes paths, preserves trailing backslashes in argv and refuses ambiguous expansions", () => {
  assert.equal(render("tool {{path}}", { path: "C:\\logs\\2026" }, "cmd"), "tool C:\\logs\\2026");
  assert.equal(render("tool --path={{path}}", { path: "C:\\my files\\" }, "cmd"), 'tool --path="C:\\my files\\\\"');
  for (const marker of ["%PATH%", "!var!", '"', "^", "&", "|", "<", ">", "(", ")"]) {
    rejects(() => render("echo {{item}}", { item: marker + "DO_NOT_DISCLOSE" }, "cmd"));
  }
});

test("invalid syntax, command substitution, quoted, escaped and concatenated fields are rejected", () => {
  for (const body of [
    "{{command}} arg", "echo ok | {{command}}", "echo ok && {{command}}", "echo {{x}}tail", "tool abc{{x}}",
    "tool a={{x}}", "tool --={{x}}", "tool --name={{x}}/sub", "echo {{x}}{{y}}", "echo '{{x}}'", 'echo "{{x}}"',
    'echo "abc {{x}} def"', "echo 'a {{x}} b'", 'echo --name="{{x}}"', "echo \\{{x}}", "echo abc\\ {{x}}",
    "echo ^ {{x}}", "echo \x60 {{x}}", "echo --% {{x}}", "echo $(cmd {{x}} )", "echo “ {{x}} ”",
    "echo {{x}", "echo }}", "echo {{}}", "echo {{x=}}", "echo {{x= }}", "echo {{x={{y}}}}",
    "echo {{9x}}", "echo {{a b}}", "echo {{__proto__}}", "echo {{constructor}}", "echo {{x}} {{x=y}}",
    "echo {{변수=a}} {{변수=b}}",
  ]) rejects(() => validateSnippet(input(body)));
});

test("the sixteen-variable limit counts distinct names, not uses", () => {
  const body = "tool " + Array.from({ length: 16 }, (_, i) => "{{x" + i + "}}").join(" ");
  assert.equal(snippetParameters(body + " {{x0}}").length, 16);
  rejects(() => snippetParameters(body + " {{추가}}"));
});

test("name, body and runtime values are checked for controls, invalid Unicode and whitespace-only text", () => {
  assert.equal(validateSnippet({ ...input("echo ok"), name: "  한글  " }).name, "한글");
  assert.equal(validateSnippet({ ...input("echo ok"), name: "🔎".repeat(80) }).name, "🔎".repeat(80));
  rejects(() => validateSnippet({ ...input("echo ok"), name: "가".repeat(81) }));
  for (const text of ["", "   ", "a\n", "a\r\n", "\tcmd", "a\0", "a\x1b", "a\x7f", "a\x85", "a\u2028", "a\u2029",
    "a\u202e", "a\u2066", "a\u061c", "a\ud800", "a\udfff", "a\ufffd"]) {
    rejects(() => validateSnippet({ ...input("echo ok"), name: text }));
    rejects(() => validateSnippet(input(text)));
    rejects(() => render("echo {{x=default}}", { x: text }));
  }
});

test("UTF-8 size limit is applied both to saved text and the complete quoted and expanded command", () => {
  const body = "한".repeat(1365);
  assert.equal(Buffer.byteLength(body), 4095);
  assert.equal(validateSnippet(input(body)).body, body);
  rejects(() => validateSnippet(input(body + "x")));
  const value = "한".repeat(1363) + "a";
  assert.equal(Buffer.byteLength(render("echo {{x}}", { x: value })), 4095);
  rejects(() => render("echo {{x}}", { x: value + "b" }));
  rejects(() => render("echo {{x}} {{x}}", { x: "v".repeat(2045) }));
  rejects(() => render("echo {{x}}", { x: "'".repeat(1100) }));
});

test("validation refuses invalid shell types, missing input, inherited values and accessors", () => {
  for (const invalid of [null, [], {}, { ...input("cmd"), body: 1 }, input("echo x", "bash"),
    Object.create(input("cmd")), { ...input("cmd"), get name() { throw new Error("DO_NOT_DISCLOSE"); } }]) {
    rejects(() => validateSnippet(invalid));
  }
  rejects(() => renderSnippet(input("ls", "posix"), {}, "cmd"));
  rejects(() => renderSnippet(input("ls"), {}, "any"));
  for (const values of [{}, Object.create({ x: "inherited" }), { x: null }, { x: 123 },
    { get x() { throw new Error("DO_NOT_DISCLOSE"); } }]) rejects(() => render("echo {{x}}", values));
});

test("sensitive names and option positions are marked across repeated parameters without saving values", () => {
  const body = "tool {{x}} --password={{x}} --api-key {{키}} {{접속_토큰}} {{clientSecret}} {{user}}";
  assert.deepEqual(snippetParameters(body), [
    { name: "x", sensitive: true }, { name: "키", sensitive: true }, { name: "접속_토큰", sensitive: true },
    { name: "clientSecret", sensitive: true }, { name: "user" },
  ]);
  assert.equal(render("tool --token={{value}}", { value: "one two" }), "tool --token='one two'");
  assert.equal(RegExp.input, "");
  assert.deepEqual(snippetParameters("tool Authorization: Basic {{data}}"), [{ name: "data", sensitive: true }]);
  for (const option of ["-u ", "--user ", "--user="]) {
    assert.deepEqual(snippetParameters("curl " + option + "{{계정}}"), [{ name: "계정", sensitive: true }]);
  }
  assert.equal(render("tool Authorization: Bearer {{data}}", { data: "demo" }), "tool Authorization: Bearer demo");
  assert.equal(exportSnippet(input(body)).includes("one two"), false);
  assert.equal(validateSnippet(input("grep password file.txt")).body, "grep password file.txt");
});

test("hardcoded secrets and secret defaults cannot be saved, exported or imported", () => {
  for (const body of [
    "export PGPASSWORD=DO_NOT_DISCLOSE", "tool --token=DO_NOT_DISCLOSE", "tool --password DO_NOT_DISCLOSE",
    "curl -H 'Authorization: Bearer DO_NOT_DISCLOSE' https://example.test", "tool private_key=DO_NOT_DISCLOSE",
    'echo {\\"password\\":\\"DO_NOT_DISCLOSE\\"}', "tool Authorization: Basic {{data=DO_NOT_DISCLOSE}}",
    "tool --api-key={{arg=DO_NOT_DISCLOSE}}", "echo {{비밀번호=DO_NOT_DISCLOSE}}", "echo {{token=DO_NOT_DISCLOSE}}",
    "curl -u {{계정=user:DO_NOT_DISCLOSE}}",
    "tool --token {{safe}} --passphrase DO_NOT_DISCLOSE", "tool {{arg=secret=DO_NOT_DISCLOSE}}",
    "psql postgresql://user:DO_NOT_DISCLOSE@db/test", "curl -u user:DO_NOT_DISCLOSE host", "-----BEGIN OPENSSH PRIVATE KEY-----",
  ]) {
    rejects(() => validateSnippet(input(body)));
    rejects(() => exportSnippet(input(body)));
    rejects(() => importSnippet(JSON.stringify({ version: 1, ...input(body) })));
  }
});

test("versioned JSON carries only the three public input fields and redacts parse errors", () => {
  const snippet = input("echo {{name=테스트}}", "powershell");
  const extra = { id: "abc", revision: 4, password: "DO_NOT_DISCLOSE", values: { name: "DO_NOT_DISCLOSE" } };
  const json = exportSnippet({ ...snippet, ...extra, toJSON() { throw new Error("DO_NOT_DISCLOSE"); } });
  assert.deepEqual(JSON.parse(json), { version: 1, ...snippet });
  assert.deepEqual(importSnippet(json), snippet);
  assert.deepEqual(importSnippet(JSON.stringify({ version: 1, ...snippet, ...extra })), snippet);
  for (const invalid of ["{DO_NOT_DISCLOSE", "null", "[]", JSON.stringify(snippet),
    JSON.stringify({ version: 2, ...snippet }), JSON.stringify({ version: "1", ...snippet })]) {
    rejects(() => importSnippet(invalid));
  }
});
