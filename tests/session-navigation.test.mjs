import assert from "node:assert/strict";
import { test } from "node:test";
import { sessionKey, sessionKeywords, sessionRows, sftpRow, terminalRow } from "../src/sessionNavigation.ts";

const profile = { project_id: "owner", name: "주문 서버", id: "private-profile", host: "private-host", username: "private-user" };
const resume = { project_id: profile.project_id, profile_id: profile.id, name: profile.name, hop_ids: ["private-hop"] };
const launch = { kind: "saved_ssh", name: profile.name, projectId: profile.project_id, profileId: profile.id };
const tab = { id: "tab-a", number: 2, pinned: false, launch, target: "private-user@private-host", directory: "/private-folder" };
const connection = { id: "files-a", terminalId: tab.id, tabNumber: tab.number, profile, route: [profile],
  endpoint: tab.target, directory: { path: tab.directory, entries: [{ name: "private-file" }] } };

test("original project ownership scopes saved and restored tabs, while local and temporary sessions follow the window", () => {
  const saved = terminalRow(tab, "SSH", "");
  const restored = terminalRow({ id: "restored-3", number: 3, restored: true, pinned: false,
    launch: { kind: "ssh", ...resume, with_files: true } }, "SSH", "");
  const routed = terminalRow({ ...tab, id: "tab-b", number: 4,
    launch: { ...launch, kind: "routed_ssh", projectId: "other", hops: [profile] } }, "SSH", "");
  const local = terminalRow({ ...tab, id: "local", launch: { kind: "local", shell: "cmd" } }, "CMD", "");
  const configured = terminalRow({ ...tab, id: "custom", localName: "private-exe",
    launch: { kind: "configured", shell: "custom" } }, "사용자 지정", "");
  const direct = terminalRow({ ...tab, id: "direct", launch: { kind: "direct_ssh", target: profile } }, "SSH", "direct");
  const temporary = sftpRow({ ...connection, terminalId: direct.id, profile: undefined, target: profile }, true);
  const terminals = [saved, restored, routed, local, configured, direct];
  const shared = [local, configured, direct, temporary];
  assert.deepEqual(sessionRows("owner", terminals, [temporary], null), [saved, restored, ...shared]);
  assert.deepEqual(sessionRows("other", terminals, [temporary], null), [routed, ...shared]);
  assert.deepEqual(sessionRows("", terminals, [temporary], null), shared);
  assert.deepEqual(shared.map(row => row.title), ["CMD 2", "사용자 지정 2", "SSH 2 · 임시 연결", "SFTP 2 · 임시 연결"]);
  assert.doesNotMatch(JSON.stringify([...terminals, temporary, sftpRow(connection, false)]), /private-/);
});

test("environment comes from the live session, never from a guess about a restored or temporary target", () => {
  assert.equal(terminalRow({ ...tab, environment: "PROD" }, "SSH", "").environment, "PROD");
  assert.equal(terminalRow({ ...tab, restored: true, launch: { kind: "ssh", ...resume } }, "SSH", "").environment, undefined);
  assert.equal(terminalRow({ ...tab, environment: "PROD", launch: { kind: "direct_ssh" } }, "SSH", "").environment, undefined);
  assert.equal(sftpRow({ ...connection, profile: { ...profile, environment: "STAGING" } }, false).environment, "STAGING");
});

test("same-name tabs keep stable, distinct commands and only their own live file rows in tab order", () => {
  const first = terminalRow(tab, "SSH", "tab-b");
  const second = terminalRow({ ...tab, id: "tab-b", number: 5 }, "SSH", "tab-b");
  const shared = sftpRow(connection, false);
  const separate = sftpRow({ ...connection, id: "files-b", terminalId: second.id, tabNumber: 5, separate: true }, true);
  const orphan = sftpRow({ ...connection, id: "orphan", terminalId: "closed" }, false);
  const rows = sessionRows("owner", [first, second], [separate, orphan, shared], null);
  assert.deepEqual(rows, [first, shared, second, separate]);
  assert.deepEqual(rows.map(row => row.active), [false, false, true, true]);
  assert.deepEqual(rows.map(sessionKey), ["session:terminal:tab-a", "session:sftp:files-a", "session:terminal:tab-b", "session:sftp:files-b"]);
  assert.equal(sessionKey(first), sessionKey({ ...first, active: true, title: "이름 변경" }));
  assert.notEqual(sessionKey(first), sessionKey({ ...shared, id: first.id }));
  assert.equal(shared.detail, "SSH 터미널과 공유");
  assert.equal(separate.detail, "터미널과 별도 연결");
  assert.equal(separate.title, "SFTP 5 · 주문 서버");
  assert.match(sessionKeywords(first), /터미널/);
  assert.match(sessionKeywords(shared), /원격 파일/);
  for (const owner of [undefined, "other"]) {
    assert.deepEqual(sessionRows("owner", [first], [{ ...shared, projectId: owner }], null), [first]);
  }
  assert.deepEqual(sessionRows("owner", [{ ...first, projectId: undefined }], [shared], null).map(row => row.kind), ["terminal"]);
});

test("only standalone SFTP suppresses the saved file selection, and only its owner sees a resume action", () => {
  const ssh = terminalRow(tab, "SSH", "");
  const linked = sftpRow(connection, true);
  const ftp = { kind: "ftp", id: "ftp", title: "FTPS", detail: "파일 전용", active: false };
  const standalone = sftpRow({ ...connection, id: "standalone", terminalId: undefined }, false);
  const rows = sessionRows("owner", [ssh], [ftp, linked], resume);
  assert.deepEqual(rows.slice(0, -1), [ssh, linked, ftp]);
  assert.deepEqual(rows.at(-1), { kind: "resume", id: profile.id, projectId: "owner", active: false,
    title: "SFTP · 주문 서버", detail: "파일 전용 · 연결 전" });
  assert.deepEqual(sessionRows("owner", [ssh], [ftp, linked, standalone], resume), [ssh, linked, ftp, standalone]);
  assert.deepEqual(sessionRows("other", [ssh], [ftp, linked, standalone], resume), [ftp]);
  assert.deepEqual(sessionRows("other", [], [], resume), []);
});

test("navigation reflects pin, unread, detached, restored and transport states without exposing recovery details", () => {
  const unread = terminalRow({ ...tab, pinned: true, unreadOutput: true }, "SSH", "");
  assert.equal(unread.unread, true);
  assert.equal(unread.detail, "열림 · 고정됨 · 새 출력");
  const lost = { exit: { transport_lost: true } };
  const cases = [
    [{ launch: { kind: "local" } }, "실행 중"],
    [{ launch: { kind: "configured" }, restored: true }, "시작 전"],
    [{ launch: { kind: "ssh", ...resume }, restored: true }, "연결 전"],
    [{ detached: true }, "별도 창"],
    [{ exit: { transport_lost: false } }, "종료"],
    [lost, "끊김"],
    [{ ...lost, recovery: {} }, "재연결 중"],
    [{ ...lost, recovery: { stopped: "private-error" } }, "끊김"],
    [{ ...lost, recovery: { opened: { id: "private-replacement" } } }, "이전 세션"],
  ];
  for (const [changes, expected] of cases) {
    const row = terminalRow({ ...tab, ...changes }, "SSH", "");
    assert.equal(row.detail, expected);
    assert.doesNotMatch(JSON.stringify(row), /private-/);
  }
});
