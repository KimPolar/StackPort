import { useId, useLayoutEffect, useRef, useState, type FormEvent } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Dialog } from "./Dialog";
import { SftpOverwriteDialog, type OverwriteDecision, type OverwriteReview } from "./SftpOverwriteDialog";
import { isLocalFilename, localFilePath, type FileSelection, type TransferDestination } from "./SftpTransferDialog";
import { SftpTransferStatus, useSftpTransfer, type TransferRunOutcome } from "./SftpTransferStatus";

type ItemState = "pending" | "running" | "saved" | "skipped" | "failed" | "cancelled";
type CollisionPolicy = "error" | "skip" | "rename" | "match_metadata" | "match_sha256" | "overwrite";
type OverwritePreview = { status: "vacant" } | { status: "identical" } | OverwriteReview;
type QueueRun = { stop: boolean };
type QueueItem = FileSelection & { status: ItemState; message?: string };
export type TransferQueueSelection = TransferDestination & { id: string; target: string; files: FileSelection[] };
const stateText: Record<ItemState, string> = {
  pending: "대기", running: "전송 중", saved: "완료", skipped: "건너뜀", failed: "실패", cancelled: "중단",
};

export function SftpTransferQueueDialog({ queue, onClose, onFilesSaved, onExitGuard }: {
  queue: TransferQueueSelection;
  onClose: () => void;
  onFilesSaved: () => void;
  onExitGuard: (guard: (() => void) | null) => void;
}) {
  const download = queue.kind === "download";
  const action = download ? "다운로드" : "업로드";
  const [folder, setFolder] = useState(download ? queue.folder : "");
  const collisionId = useId();
  const [collision, setCollision] = useState<CollisionPolicy>("error");
  const [items, setItems] = useState<QueueItem[]>(() => queue.files.map(file => ({ ...file, status: "pending" })));
  const [running, setRunning] = useState(false);
  const [choosing, setChoosing] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [checking, setChecking] = useState(false);
  const [review, setReview] = useState<OverwriteReview | null>(null);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const run = useRef<QueueRun | null>(null);
  const reviewResponse = useRef<((decision: OverwriteDecision) => void) | null>(null);
  const transfer = useSftpTransfer(queue.id, action);
  const completed = items.filter(item => item.status === "saved").length;
  const skipped = items.filter(item => item.status === "skipped").length;
  const failed = items.filter(item => item.status === "failed").length;
  const current = items.find(item => item.status === "running");
  const started = running || items.some(item => item.status !== "pending");

  useLayoutEffect(() => {
    if (!running) return;
    onExitGuard(() => setNotice("전송을 마치거나 중지한 뒤 창을 닫으세요."));
    return () => onExitGuard(null);
  }, [running, onExitGuard]);

  useLayoutEffect(() => () => {
    if (run.current) run.current.stop = true;
    reviewResponse.current?.({ kind: "stop" });
    reviewResponse.current = null;
  }, []);

  function update(location: string, status: ItemState, message?: string) {
    setItems(previous => previous.map(item => item.location === location ? { ...item, status, message } : item));
  }

  async function chooseFolder() {
    setChoosing(true);
    setError("");
    try {
      const picked = await invoke<string | null>("choose_local_browse_directory");
      if (picked) setFolder(picked);
    } catch (cause) {
      setError(String(cause));
    } finally {
      setChoosing(false);
    }
  }

  function decideOverwrite(decision: OverwriteDecision) {
    const respond = reviewResponse.current;
    reviewResponse.current = null;
    setReview(null);
    respond?.(decision);
  }

  async function runItem(item: FileSelection, request: QueueRun): Promise<TransferRunOutcome> {
    const input = queue.kind === "download"
      ? { kind: "download", source: { kind: "token", value: item.location }, destination: localFilePath(folder.trim(), item.name) } as const
      : { kind: "upload", source: item.location, directory: { kind: "token", value: queue.remoteDirectory }, filename: item.name } as const;
    const { kind, ...args } = input;
    const command = kind === "download" ? "download_sftp_file" : "upload_sftp_file";
    if (collision !== "overwrite") return transfer.runOutcome(command, { ...args, collision });

    let preview: OverwritePreview;
    setChecking(true);
    try {
      preview = await invoke<OverwritePreview>("preview_sftp_overwrite", { id: queue.id, input });
    } catch (cause) {
      return { status: "failed", error: String(cause) };
    } finally {
      setChecking(false);
    }
    const cancelled = { status: "cancelled", cleanup_warning: null, audit_warning: null } as const;
    if (preview.status !== "review" && request.stop) return cancelled;
    if (preview.status === "vacant") return transfer.runOutcome(command, args);
    if (preview.status === "identical") return { status: "skipped", reason: "SHA-256이 같습니다.", audit_warning: null };
    const decision = request.stop ? { kind: "stop" } as const : await new Promise<OverwriteDecision>(resolve => {
      reviewResponse.current = resolve;
      setReview(preview);
    });
    if (decision.kind === "replace" && !request.stop) {
      return transfer.runOutcome("overwrite_sftp_file", { token: preview.token, confirmation: decision.confirmation });
    }
    await invoke("discard_sftp_overwrite", { id: queue.id, token: preview.token }).catch(() => {});
    if (decision.kind === "stop" || request.stop) {
      request.stop = true;
      return cancelled;
    }
    return { status: "skipped", reason: "덮어쓰기를 건너뛰었습니다.", audit_warning: null };
  }

  async function start(event: FormEvent) {
    event.preventDefault();
    if (run.current || choosing || (download && !folder.trim())) return;
    const request = { stop: false };
    run.current = request;
    setRunning(true);
    setNotice("");
    setError("");
    let saved = 0;
    try {
      for (const item of items.filter(item => item.status !== "saved" && item.status !== "skipped")) {
        if (request.stop) break;
        if (download && !isLocalFilename(item.name)) {
          update(item.location, "failed", "파일 이름을 그대로 저장할 수 없습니다. 개별 다운로드에서 저장 이름을 지정하세요.");
          continue;
        }
        update(item.location, "running");
        const outcome = await runItem(item, request);
        transfer.clearFeedback();
        if (outcome.status === "saved") {
          saved++;
          update(item.location, "saved", [outcome.saved_as && `저장 이름 · ${outcome.saved_as}`, outcome.warning, outcome.audit_warning].filter(Boolean).join(" "));
        } else if (outcome.status === "skipped") {
          update(item.location, "skipped", [outcome.reason, outcome.audit_warning].filter(Boolean).join(" "));
        } else if (outcome.status === "cancelled") {
          update(item.location, "cancelled", [outcome.cleanup_warning, outcome.audit_warning].filter(Boolean).join(" "));
          break;
        } else {
          update(item.location, "failed", outcome.error);
        }
      }
    } finally {
      run.current = null;
      setRunning(false);
      setStopping(false);
      if (saved) onFilesSaved();
    }
  }

  function stop() {
    if (!run.current) return;
    run.current.stop = true;
    setStopping(true);
    if (transfer.canCancel) void transfer.cancel();
  }

  return <><Dialog title={`파일 일괄 ${action}`} className="sftp-queue-dialog" busy={running || choosing} onClose={onClose}>
    <form onSubmit={event => void start(event)}>
      <div className="sftp-queue-location">
        <p className="form-note">{queue.target}</p>
        {queue.kind === "download" ? <label className="field">로컬 저장 폴더<span className="file-input">
          <input value={folder} required disabled={running || completed > 0 || choosing} onChange={event => setFolder(event.target.value)}
            placeholder="기존 폴더의 절대 경로" />
          <button type="button" className="secondary small" disabled={running || completed > 0 || choosing} onClick={() => void chooseFolder()}>폴더 선택</button>
        </span></label> : <p className="form-note">원격 저장 폴더 <strong>{queue.remotePath}</strong></p>}
        <div className="field sftp-queue-policy">
          <label htmlFor={collisionId}>이름 충돌 시</label>
          <select id={collisionId} value={collision} disabled={running || completed + skipped === items.length}
            onChange={event => setCollision(event.target.value as CollisionPolicy)}>
            <option value="error">실패로 표시</option>
            <option value="skip">건너뛰기</option>
            <option value="rename">새 이름으로 저장</option>
            <option value="match_metadata">크기·수정 시각이 같으면 건너뛰기</option>
            <option value="match_sha256">SHA-256이 같으면 건너뛰기</option>
            <option value="overwrite">검토 후 덮어쓰기</option>
          </select>
        </div>
      </div>
      <ul className="sftp-queue-list" aria-label="전송 파일">
        {items.map(item => <li key={item.location} data-status={item.status}>
          <strong>{item.name}</strong>
          <span>{stateText[item.status]}</span>
          {item.message && <p>{item.message}</p>}
        </li>)}
      </ul>
      <div className="sftp-queue-footer">
        {current && <p className="sftp-queue-current">{current.name}</p>}
        {checking && <p className="form-note" role="status">덮어쓸 파일의 SHA-256을 확인하는 중…</p>}
        <SftpTransferStatus transfer={transfer} />
        {stopping && <p className="form-note" role="status">현재 항목을 정리한 뒤 대기 중인 전송을 멈춥니다.</p>}
        {notice && <p className="form-note" role="status">{notice}</p>}
        {error && <p className="form-error" role="alert">{error}</p>}
        <div className="sftp-queue-actions">
          <p className="form-note" role="status">{items.length}개 · 완료 {completed}개{skipped > 0 && ` · 건너뜀 ${skipped}개`}{failed > 0 && ` · 실패 ${failed}개`}</p>
          {running ? <button type="button" className="secondary small" disabled={stopping} onClick={stop}>전송 중지</button>
            : <button type="submit" className="primary small" disabled={choosing || completed + skipped === items.length || (download && !folder.trim())}>
              {started ? "남은 파일 전송" : `${action} 시작`}
            </button>}
        </div>
      </div>
    </form>
  </Dialog>
    {review && <SftpOverwriteDialog key={review.token} review={review} direction={queue.kind} onDecide={decideOverwrite} />}
  </>;
}
