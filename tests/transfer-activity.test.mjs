import { strict as assert } from "node:assert";
import { afterEach, test } from "node:test";
import { beginTransfer, clearRecentTransfers, subscribeTransfers, transferSnapshot } from "../src/transferActivity.ts";

afterEach(() => {
  clearRecentTransfers();
  assert.equal(transferSnapshot().length, 0);
});

test("snapshots stay stable until phase or progress changes and late callbacks are ignored", () => {
  const updates = [];
  const unsubscribe = subscribeTransfers(() => updates.push(transferSnapshot()));
  const request = beginTransfer("download_sftp_file", "다운로드");
  const first = transferSnapshot();
  clearRecentTransfers();
  assert.equal(transferSnapshot(), first);
  const progress = { transferred: "9007199254740993", total: null, verifying: false };
  request.progress(progress);
  const running = transferSnapshot();
  request.progress(progress);
  assert.equal(transferSnapshot(), running);
  assert.equal(first[0].bytes, "0");
  assert.equal(running[0].bytes, progress.transferred);
  assert.equal(running[0].total, null);
  request.setCancelling(true);
  request.progress({ ...progress, total: progress.transferred, verifying: true });
  assert.equal(transferSnapshot()[0].phase, "cancelling");
  request.setCancelling(false);
  assert.equal(transferSnapshot()[0].phase, "verifying");
  request.finish({ status: "saved", bytes: progress.transferred });
  const completed = transferSnapshot();
  assert.equal(completed[0].total, progress.transferred);
  assert.equal(typeof completed[0].endedAt, "number");
  request.progress(progress);
  request.setCancelling(true);
  request.finish({ status: "failed" });
  assert.equal(transferSnapshot(), completed);
  unsubscribe();
  clearRecentTransfers();
  assert.deepEqual(updates.map(items => items[0].phase), ["running", "running", "cancelling", "cancelling", "verifying", "saved"]);
});

test("queue entries and concurrent requests keep distinct identities, with only 12 finished rows", () => {
  const inFlight = Array.from({ length: 15 }, () => beginTransfer("copy_between_sftp_sessions", "복사"));
  const active = transferSnapshot();
  assert.equal(new Set(active.map(row => row.id)).size, 15);
  for (let n = 0; n < 16; n++) {
    const transfer = beginTransfer("upload_ftp_file", "업로드");
    transfer.finish({ status: "saved", bytes: String(n) });
  }
  const snapshot = transferSnapshot();
  assert.deepEqual(snapshot.slice(0, 15), active);
  assert.deepEqual(snapshot.slice(15).map(item => item.bytes), Array.from({ length: 12 }, (_, n) => String(15 - n)));
  clearRecentTransfers();
  assert.deepEqual(transferSnapshot(), active);
  for (const transfer of inFlight) transfer.finish({ status: "cancelled" });
  assert.equal(transferSnapshot().length, 12);
  assert.equal(transferSnapshot()[0].id, active[0].id);
});

test("only fixed action labels, phases and byte counts reach the monitor", () => {
  const secret = "/private/server/file";
  for (const [command, action, protocol, label, status] of [
    ["download_ftp_file", secret, "FTP", "다운로드", "failed"],
    ["upload_ftp_file", secret, "FTP", "업로드", "cancelled"],
    ["download_sftp_file", secret, "SFTP", "다운로드", "resume_ready"],
    ["upload_sftp_file", secret, "SFTP", "업로드", "unconfirmed"],
    ["copy_sftp_file", secret, "SFTP", "복사", "skipped"],
    ["copy_between_sftp_sessions", secret, "SFTP", "서버 간 복사", "saved"],
    ["overwrite_sftp_file", "다운로드", "SFTP", "다운로드", "saved"],
    ["overwrite_sftp_file", secret, "SFTP", "덮어쓰기", "saved"],
    ["save_sftp_editor", secret, "SFTP", "편집 파일 저장", "failed"],
    ["apply_sftp_archive", "보관 파일 풀기", "SFTP", "보관 파일 풀기", "saved"],
    [secret, secret, "SFTP", "파일 전송", "unconfirmed"],
  ]) {
    const request = beginTransfer(command, action);
    request.progress({ transfer_id: secret, transferred: secret, total: secret, verifying: false });
    assert.equal(JSON.stringify(transferSnapshot()).includes(secret), false);
    request.finish({ status, bytes: "24", received: "8", saved_as: secret, reason: secret, error: secret, audit_warning: secret });
    const [row] = transferSnapshot();
    assert.equal(row.protocol, protocol);
    assert.equal(row.action, label);
    assert.equal(row.phase, status);
    assert.equal(row.bytes, status === "saved" ? "24" : status === "resume_ready" ? "8" : "0");
    assert.equal(JSON.stringify(row).includes(secret), false);
  }
});
