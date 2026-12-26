import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { historyScopeKey } from "../src/terminalHistory.ts";
import { historyPromptReady } from "../src/terminalHistoryCapture.ts";

const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "./terminalHistory" && context.parentURL?.endsWith("/src/localTerminal.ts")) {
      return next(specifier + ".ts", context);
    }
    return next(specifier, context);
  },
});
const { convertDrivePath, emptyLocalOptions, validateLocalOptions } = await import("../src/localTerminal.ts");
hooks.deregister();

test("Windows drive paths map both ways with the appropriate Git Bash or WSL mount", () => {
  for (const [windows, git, wsl] of [
    ["C:\\", "/c/", "/mnt/c/"],
    ["D:\\자료 폴더\\김's & 100%\\", "/d/자료 폴더/김's & 100%/", "/mnt/d/자료 폴더/김's & 100%/"],
    ["Z:\\work\\한글😀.txt", "/z/work/한글😀.txt", "/mnt/z/work/한글😀.txt"],
  ]) {
    assert.equal(convertDrivePath(windows, "git-bash"), git);
    assert.equal(convertDrivePath(git, "git-bash"), windows);
    assert.equal(convertDrivePath(windows, "wsl"), wsl);
    assert.equal(convertDrivePath(wsl, "wsl"), windows);
  }
  assert.equal(convertDrivePath("e:/dir/name", "git-bash"), "/e/dir/name");
  assert.equal(convertDrivePath("/mnt/d", "wsl"), "D:\\");
  assert.equal(convertDrivePath("/d", "git-bash"), "D:\\");
});

test("ambiguous mount, relative, network, device and lossy path conversions are refused", () => {
  for (const path of ["D:", ".", "..", "C:one", "\\\\host\\share", "//server/share", "\\\\?\\C:\\foo",
    "/tmp", "/usr/bin", "/mnt/c/../etc", "/mnt/c/A\\B", "/c/a\\b", "C:\\a\\..\\b", "C:\\this:stream",
    "C:\\NUL.txt", "C:\\COM1", "C:\\dir\\file.", "C:\\dir\\file ", "D:\\fold\u202eer", "C:\\a\rZ", "D:\\a\\\\b"]) {
    for (const mode of ["git-bash", "wsl"]) assert.throws(() => convertDrivePath(path, mode), path);
  }
  assert.throws(() => convertDrivePath("/c/work", "wsl"));
  assert.throws(() => convertDrivePath("/mnt/c/work", "git-bash"));
  assert.throws(() => convertDrivePath("C:/work", "unknown"));
});

test("local options preserve literal values and ordered paths without retaining references", () => {
  const input = { ...emptyLocalOptions("powershell"), pathEntries: ["D:/my bin", "C:\\다른 프로그램"],
    directory: "e:/work space", environment: [{ name: "SP_LOCAL", value: "  A & B=한글  " }], args: ["foo"] };
  const checked = validateLocalOptions(input);
  input.environment[0].value = "changed";
  input.pathEntries.pop();
  assert.deepEqual(checked, { shell: "powershell", executable: null, distribution: null,
    directory: "E:\\work space", pathEntries: ["D:\\my bin", "C:\\다른 프로그램"],
    environment: [{ name: "SP_LOCAL", value: "  A & B=한글  " }] });
});

test("rejects conflicting launch types and never includes private values in validation errors", () => {
  const base = emptyLocalOptions("cmd");
  const pair = (name, value = "PRIVATE") => ({ name, value });
  for (const options of [
    { shell: "not-a-shell" }, { shell: "custom" }, { shell: "custom", executable: "D:\\work.cmd" },
    { executable: "D:\\work.exe" }, { shell: "wsl" }, { shell: "wsl", distribution: "-e" },
    { shell: "wsl", distribution: "Dev", pathEntries: ["D:\\work"] }, { distribution: "Dev" },
    { directory: "D:\\work\nPRIVATE" }, { pathEntries: ["C:\\bin", "c:/BIN/"] }, { pathEntries: ["C:\\x;y"] },
    { environment: [pair("x"), pair("X")] }, { environment: [pair("9ABC")] },
    { environment: [pair("name", "PRIVATE\r\n")] }, { environment: [pair("PATH")] },
    { environment: [pair("SOME_TOKEN")] }, { environment: [pair("NAME", "password=PRIVATE")] },
    { environment: [pair("SP_TEST", "글".repeat(1366))] }, { environment: Array(65).fill(pair("TEST")) },
    { pathEntries: Array(33).fill("C:\\bin") },
  ]) {
    assert.throws(() => validateLocalOptions({ ...base, ...options }), e => !String(e).includes("PRIVATE"));
  }
});

test("configured tabs isolate history and unknown executables cannot receive prompt automation", () => {
  const launch = { kind: "configured", shell: "cmd" };
  assert.notEqual(historyScopeKey(launch, "a"), historyScopeKey(launch, "b"));
  assert.notEqual(historyScopeKey(launch, "a"), historyScopeKey({ kind: "local", shell: "cmd" }, "a"));
  const row = { isWrapped: false, getCell: () => ({ isInvisible: () => false }),
    translateToString: (trim, start = 0) => "$ ".slice(start) };
  const terminal = { buffer: { active: { type: "normal", baseY: 0, cursorY: 0, cursorX: 2,
    getLine: i => i === 0 ? row : undefined } }, modes: { mouseTrackingMode: "none" }, cols: 80 };
  for (const shell of ["git-bash", "wsl"]) assert.equal(historyPromptReady(terminal, shell), true);
  assert.equal(historyPromptReady(terminal, "custom"), false);
});
