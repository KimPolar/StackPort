import { useId, useLayoutEffect, useRef, useState, type FormEvent } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Dialog } from "./Dialog";
import { SftpOverwriteDialog, type OverwriteDecision, type OverwriteReview } from "./SftpOverwriteDialog";
import { isLocalFilename, localFilePath, type FileSelection, type TransferDestination } from "./SftpTransferDialog";
import { SftpTransferStatus, useSftpTransfer, type TransferRunOutcome } from "./SftpTransferStatus";

type ItemState = "pending" | "running" | "saved" | "skipped" | "failed" | "cancelled" | "unconfirmed";
type CollisionPolicy = "error" | "skip" | "rename" | "match_metadata" | "match_sha256" | "overwrite";
type OverwritePreview = { status: "vacant" } | { status: "identical" } | OverwriteReview;
type QueueRun = { stop: boolean };
type QueueItem = FileSelection & { status: ItemState; message?: string; received?: string };
type QueueHealth = { connected: boolean; publication_state_available: boolean; unconfirmed_path: string | null };
type QueueOutcome = TransferRunOutcome | { status: "failed"; error: string; beforeTransfer: true };
export type TransferQueueSelection = TransferDestination & {
  id: string; target: string; files: FileSelection[]; remoteDirectory: string;
  ignoredLocalItems?: number;
};
const stateText: Record<ItemState, string> = {
  pending: "대기", running: "전송 중", saved: "완료", skipped: "건너뜀", failed: "실패", cancelled: "중단", unconfirmed: "저장 미확인",
};
const canRetryItem = (item: QueueItem) => !["saved", "skipped", "unconfirmed"].includes(item.status);
const numbers = new Intl.NumberFormat("ko-KR");

export function FileTransferQueueDialog({ queue, protocol, onClose, onFilesSaved, onExitGuard, reconnecting, onReconnect }: {
  queue: TransferQueueSelection;
  protocol: "SFTP" | "FTP" | "FTPS";
  onClose: () => void;
  onFilesSaved: () => void;
  onExitGuard: (guard: (() => void) | null) => void;
  reconnecting: boolean;
  onReconnect: () => void;
}) {
  const ftp = protocol !== "SFTP";
  const beginDownloadQueue = ftp ? "begin_ftp_download_queue" : "begin_sftp_download_queue";
  const closeDownloadQueue = ftp ? "close_ftp_download_queue" : "close_sftp_download_queue";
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
  const [disconnectedId, setDisconnectedId] = useState<string | null>(null);
  const run = useRef<QueueRun | null>(null);
  const downloadQueue = useRef<string | null>(null);
  const reviewResponse = useRef<((decision: OverwriteDecision) => void) | null>(null);
  const transfer = useSftpTransfer(queue.id, action, ftp ? "cancel_ftp_transfer" : "cancel_sftp_transfer");
  const completed = items.filter(item => item.status === "saved").length;
  const skipped = items.filter(item => item.status === "skipped").length;
  const failed = items.filter(item => item.status === "failed").length;
  const unconfirmed = items.filter(item => item.status === "unconfirmed").length;
  const remaining = items.some(canRetryItem);
  const canResume = items.some(item => Boolean(item.received));
  const disconnected = disconnectedId === queue.id;
  const current = items.find(item => item.status === "running");
  const started = running || items.some(item => item.status !== "pending");

  useLayoutEffect(() => {
    if (!running && !reconnecting) return;
    onExitGuard(() => setNotice(reconnecting ? "다시 연결하는 요청이 끝난 뒤 앱을 닫으세요." : "전송을 마치거나 중지한 뒤 창을 닫으세요."));
    return () => onExitGuard(null);
  }, [running, reconnecting, onExitGuard]);

  useLayoutEffect(() => () => {
    if (run.current) run.current.stop = true;
    reviewResponse.current?.({ kind: "stop" });
    reviewResponse.current = null;
    const id = downloadQueue.current;
    downloadQueue.current = null;
    if (id) void invoke(closeDownloadQueue, { id }).catch(() => {});
  }, [closeDownloadQueue]);

  function update(location: string, status: ItemState, message?: string, received?: string) {
    setItems(previous => previous.map(item => item.location === location ? { ...item, status, message, received } : item));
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

  async function runItem(item: QueueItem, request: QueueRun): Promise<QueueOutcome> {
    if (ftp) {
      return queue.kind === "download"
        ? transfer.runOutcome("download_ftp_file", { input: {
          source: item.location, destination: localFilePath(folder.trim(), item.name), queue_id: downloadQueue.current,
        } })
        : transfer.runOutcome("upload_ftp_file", { input: { source: item.location, directory: queue.remoteDirectory, filename: item.name } });
    }
    const input = queue.kind === "download"
      ? { kind: "download", source: { kind: "token", value: item.location }, destination: localFilePath(folder.trim(), item.name) } as const
      : { kind: "upload", source: item.location, directory: { kind: "token", value: queue.remoteDirectory }, filename: item.name } as const;
    const { kind, ...args } = input;
    const command = kind === "download" ? "download_sftp_file" : "upload_sftp_file";
    const queueArgs = kind === "download" ? { ...args, queueId: downloadQueue.current } : args;
    if (collision !== "overwrite") return transfer.runOutcome(command, { ...queueArgs, collision });
    if (item.received) return transfer.runOutcome(command, queueArgs);

    let preview: OverwritePreview;
    setChecking(true);
    try {
      preview = await invoke<OverwritePreview>("preview_sftp_overwrite", { id: queue.id, input });
    } catch (cause) {
      return { status: "failed", error: String(cause), beforeTransfer: true };
    } finally {
      setChecking(false);
    }
    const cancelled = { status: "cancelled", cleanup_warning: null, audit_warning: null } as const;
    if (preview.status !== "review" && request.stop) return cancelled;
    if (preview.status === "vacant") return transfer.runOutcome(command, queueArgs);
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
    if (run.current || choosing || reconnecting || disconnected || !remaining || (download && !folder.trim())) return;
    const request = { stop: false };
    run.current = request;
    setRunning(true);
    setDisconnectedId(null);
    setNotice("");
    setError("");
    let saved = 0;
    try {
      if (download && !downloadQueue.current) {
        const id = await invoke<string>(beginDownloadQueue);
        if (request.stop) {
          await invoke(closeDownloadQueue, { id });
          return;
        }
        downloadQueue.current = id;
      }
      const pending = items.filter(canRetryItem);
      if (canResume) pending.sort((left, right) => Number(Boolean(right.received)) - Number(Boolean(left.received)));
      for (const item of pending) {
        if (request.stop) break;
        if (download && !isLocalFilename(item.name)) {
          update(item.location, "failed", "파일 이름을 그대로 저장할 수 없습니다. 개별 다운로드에서 저장 이름을 지정하세요.");
          continue;
        }
        update(item.location, "running", undefined, item.received);
        const outcome = await runItem(item, request);
        transfer.clearFeedback();
        if (outcome.status === "saved") {
          saved++;
          update(item.location, "saved", [outcome.saved_as && `저장 이름 · ${outcome.saved_as}`,
            outcome.resumed_from && `${numbers.format(BigInt(outcome.resumed_from))} B 지점부터 이어받았습니다.`,
            outcome.warning, outcome.audit_warning].filter(Boolean).join(" "));
        } else if (outcome.status === "skipped") {
          update(item.location, "skipped", [outcome.reason, outcome.audit_warning].filter(Boolean).join(" "));
        } else if (outcome.status === "cancelled") {
          update(item.location, "cancelled", [outcome.cleanup_warning, outcome.audit_warning].filter(Boolean).join(" "));
          break;
        } else if (outcome.status === "resume_ready") {
          update(item.location, "failed",
            [outcome.error, `이미 받은 ${numbers.format(BigInt(outcome.received))} B를 보관했습니다.`, outcome.audit_warning].filter(Boolean).join(" "),
            outcome.received);
          const connected = ftp
            ? await invoke<boolean>("ftp_queue_connected", { id: queue.id }).catch(() => false)
            : (await invoke<QueueHealth>("sftp_queue_health", { id: queue.id, location: queue.remoteDirectory }).catch(() => null))?.connected;
          if (!connected) setDisconnectedId(queue.id);
          break;
        } else if (ftp) {
          const unconfirmed = outcome.status === "unconfirmed";
          update(item.location, unconfirmed ? "unconfirmed" : "failed", outcome.error);
          const connected = await invoke<boolean>("ftp_queue_connected", { id: queue.id }).catch(() => false);
          if (!connected) setDisconnectedId(queue.id);
          if (unconfirmed || !connected) break;
        } else {
          const health = await invoke<QueueHealth>("sftp_queue_health", { id: queue.id, location: queue.remoteDirectory })
            .catch(() => null);
          const publicationUnknown = !download && !("beforeTransfer" in outcome)
            && (!health?.publication_state_available || Boolean(health.unconfirmed_path));
          if (publicationUnknown) {
            const path = health?.unconfirmed_path;
            update(item.location, "unconfirmed", [path && `원격 저장 경로 · ${path}`, outcome.error].filter(Boolean).join(" "));
          } else {
            update(item.location, "failed", outcome.error);
          }
          if (!health?.connected) {
            setDisconnectedId(queue.id);
            break;
          }
          if (publicationUnknown) break;
        }
      }
    } catch (cause) {
      setError(String(cause));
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
    void transfer.cancel();
  }

  return <><Dialog title={`파일 일괄 ${action}`} className="sftp-queue-dialog" busy={running || choosing || reconnecting} onClose={onClose}>
    <form onSubmit={event => void start(event)}>
      <div className="sftp-queue-location">
        <p className="form-note">{queue.target}</p>
        {queue.kind === "download" ? <label className="field">로컬 저장 폴더<span className="file-input">
          <input value={folder} required disabled={running || completed > 0 || canResume || choosing || reconnecting} onChange={event => setFolder(event.target.value)}
            placeholder="기존 폴더의 절대 경로" />
          <button type="button" className="secondary small" disabled={running || completed > 0 || canResume || choosing || reconnecting} onClick={() => void chooseFolder()}>폴더 선택</button>
        </span></label> : <p className="form-note">원격 저장 폴더 <strong>{queue.remotePath}</strong></p>}
        {ftp ? <p className="form-note">{download ? "같은 이름의 로컬 파일은 보존합니다." : "서버가 업로드 파일마다 고유 이름을 할당합니다."}</p> : <div className="field sftp-queue-policy">
          <label htmlFor={collisionId}>이름 충돌 시</label>
          <select id={collisionId} value={collision} disabled={running || reconnecting || canResume || !remaining}
            onChange={event => setCollision(event.target.value as CollisionPolicy)}>
            <option value="error">실패로 표시</option>
            <option value="skip">건너뛰기</option>
            <option value="rename">새 이름으로 저장</option>
            <option value="match_metadata">크기·수정 시각이 같으면 건너뛰기</option>
            <option value="match_sha256">SHA-256이 같으면 건너뛰기</option>
            <option value="overwrite">검토 후 덮어쓰기</option>
          </select>
        </div>}
        {!!queue.ignoredLocalItems && <p className="form-note">
          {numbers.format(queue.ignoredLocalItems)}개 항목은 일반 파일이 아니거나 접근할 수 없어 제외했습니다.
        </p>}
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
        {disconnected && <p className="form-error" role="alert">{protocol} 응답이 끊겼습니다. {canResume
          ? "다시 연결한 뒤 보관한 부분을 확인하고 이어받을 수 있습니다."
          : "다시 연결한 뒤 남은 파일을 처음부터 전송할 수 있습니다."}</p>}
        {disconnectedId && !disconnected && <p className="form-note" role="status">원래 {protocol} 대상에 다시 연결했습니다.</p>}
        {unconfirmed > 0 && <p className="form-note">저장 미확인 파일은 재전송에서 제외됩니다. 원격 폴더에서 저장 결과를 확인하세요.</p>}
        {notice && <p className="form-note" role="status">{notice}</p>}
        {error && <p className="form-error" role="alert">{error}</p>}
        <div className="sftp-queue-actions">
          <p className="form-note" role="status">{items.length}개 · 완료 {completed}개{skipped > 0 && ` · 건너뜀 ${skipped}개`}{failed > 0 && ` · 실패 ${failed}개`}{unconfirmed > 0 && ` · 저장 미확인 ${unconfirmed}개`}</p>
          {running ? <button type="button" className="secondary small" disabled={stopping} onClick={stop}>전송 중지</button>
            : disconnected ? <button type="button" className="primary small" disabled={reconnecting || choosing} onClick={onReconnect}>
              {reconnecting ? `${protocol} 연결 중…` : `${protocol} 다시 연결`}
            </button> : remaining ? <button type="submit" className="primary small" disabled={choosing || (download && !folder.trim())}>
              {started ? "남은 파일 전송" : `${action} 시작`}
            </button> : <button type="button" className="secondary small" onClick={onClose}>확인</button>}
        </div>
      </div>
    </form>
  </Dialog>
    {review && <SftpOverwriteDialog key={review.token} review={review} direction={queue.kind} onDecide={decideOverwrite} />}
  </>;
}
