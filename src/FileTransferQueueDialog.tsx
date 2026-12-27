import { useId, useLayoutEffect, useRef, useState, type FormEvent } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Dialog } from "./Dialog";
import { SftpOverwriteDialog, type OverwriteDecision, type OverwriteReview } from "./SftpOverwriteDialog";
import { isLocalFilename, localFilePath, type FileSelection, type TransferDestination } from "./SftpTransferDialog";
import { SftpTransferStatus, useSftpTransfer, type TransferRunOutcome } from "./SftpTransferStatus";
import { SftpFolderLabel } from "./SftpFolderLabel";
import { listedItemSnapshot, type SftpListedItem } from "./SftpNameDialog";
import { copyDestination, type PairQueue } from "./sftpPair";

type ItemState = "pending" | "running" | "saved" | "skipped" | "failed" | "cancelled" | "unconfirmed";
type CollisionPolicy = "error" | "skip" | "rename" | "match_metadata" | "match_sha256" | "overwrite";
type OverwritePreview = { status: "vacant" } | { status: "identical" } | OverwriteReview;
type QueueRun = { stop: boolean; pause: boolean };
type QueueItem = FileSelection & { status: ItemState; source?: SftpListedItem; message?: string; received?: string; sha256?: string };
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

type QueueProps = {
  onClose: () => void;
  onFilesSaved: () => void;
  onExitGuard: (guard: (() => void) | null) => void;
} & (
  | { queue: TransferQueueSelection; protocol: "SFTP" | "FTP" | "FTPS"; reconnecting: boolean; onReconnect: () => void; pairValid?: never }
  | { queue: PairQueue; protocol: "SFTP"; pairValid: boolean; reconnecting?: never; onReconnect?: never }
);

export function FileTransferQueueDialog({ queue, protocol, pairValid = true, onClose, onFilesSaved, onExitGuard, reconnecting = false, onReconnect }: QueueProps) {
  const ftp = protocol !== "SFTP";
  const beginDownloadQueue = ftp ? "begin_ftp_download_queue" : "begin_sftp_download_queue";
  const closeDownloadQueue = ftp ? "close_ftp_download_queue" : "close_sftp_download_queue";
  const download = queue.kind === "download";
  const paired = queue.kind === "copy";
  const destination = paired ? copyDestination(queue) : { location: queue.remoteDirectory, path: download ? queue.folder : queue.remotePath };
  const queueId = paired ? queue.to.id : queue.id;
  const remoteDirectory = destination.location;
  const production = paired && queue.to.environment === "PROD";
  const [confirmation, setConfirmation] = useState("");
  const action = paired ? "복사" : download ? "다운로드" : "업로드";
  const [folder, setFolder] = useState(download ? queue.folder : "");
  const collisionId = useId();
  const [collision, setCollision] = useState<CollisionPolicy>("error");
  const [items, setItems] = useState<QueueItem[]>(() => paired
    ? queue.files.map(file => ({ name: file.name, location: file.location, source: file, status: "pending" }))
    : queue.files.map(file => ({ ...file, status: "pending" })));
  const [running, setRunning] = useState(false);
  const [hasNext, setHasNext] = useState(false);
  const [pause, setPause] = useState<"requested" | Set<string> | null>(null);
  const paused = pause instanceof Set ? pause : null;
  const [choosing, setChoosing] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [checking, setChecking] = useState(false);
  const [review, setReview] = useState<OverwriteReview | null>(null);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [disconnectedId, setDisconnectedId] = useState<string | null>(null);
  const run = useRef<QueueRun | null>(null);
  const list = useRef<HTMLUListElement>(null);
  const approval = useRef<HTMLInputElement>(null);
  const submit = useRef<HTMLButtonElement>(null);
  const downloadQueue = useRef<string | null>(null);
  const reviewResponse = useRef<((decision: OverwriteDecision) => void) | null>(null);
  const transfer = useSftpTransfer(queueId, action, ftp ? "cancel_ftp_transfer" : "cancel_sftp_transfer");
  const completed = items.filter(item => item.status === "saved").length;
  const skipped = items.filter(item => item.status === "skipped").length;
  const failed = items.filter(item => item.status === "failed").length;
  const unconfirmed = items.filter(item => item.status === "unconfirmed").length;
  const remaining = items.some(canRetryItem);
  const canResume = items.some(item => Boolean(item.received));
  const disconnected = disconnectedId === queueId;
  const ready = pairValid && (!production || confirmation === "PROD") && (!download || !!folder.trim());
  const current = items.find(item => item.status === "running");
  const started = running || items.some(item => item.status !== "pending");

  useLayoutEffect(() => {
    if (current) list.current?.querySelector('[data-status="running"]')?.scrollIntoView({ block: "nearest" });
  }, [current?.location]);

  useLayoutEffect(() => {
    if (running || !started || !remaining || !pairValid || disconnected) return;
    if (production) approval.current?.focus();
    else if (paused) submit.current?.focus();
  }, [running, started, remaining, pairValid, disconnected, production, paused]);

  useLayoutEffect(() => {
    if (!pairValid && run.current && !run.current.stop) stop();
  }, [pairValid]);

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

  function update(location: string, status: ItemState, message?: string, received?: string, sha256?: string) {
    setItems(previous => previous.map(item => item.location === location ? { ...item, status, message, received, sha256 } : item));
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
    if (queue.kind === "copy") {
      if (!item.source || collision === "overwrite") {
        return { status: "failed", error: "복사할 파일과 충돌 정책을 다시 확인하세요.", beforeTransfer: true };
      }
      return transfer.runOutcome("copy_between_sftp_sessions", {
        sourceId: queue.from.id, parent: queue.from.location, source: listedItemSnapshot(item.source),
        directory: remoteDirectory, name: null, confirmation, collision,
      });
    }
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
    if (run.current || choosing || reconnecting || disconnected || !remaining || !ready) return;
    const request = { stop: false, pause: false };
    run.current = request;
    setPause(null);
    setHasNext(false);
    setRunning(true);
    setDisconnectedId(null);
    setNotice("");
    setError("");
    try {
      if (download && !downloadQueue.current) {
        const id = await invoke<string>(beginDownloadQueue);
        if (request.stop) {
          await invoke(closeDownloadQueue, { id });
          return;
        }
        downloadQueue.current = id;
      }
      const pending = items.filter(item => canRetryItem(item) && (!paused || paused.has(item.location)));
      if (canResume) pending.sort((left, right) => Number(Boolean(right.received)) - Number(Boolean(left.received)));
      for (const [index, item] of pending.entries()) {
        if (request.stop) break;
        if (request.pause) {
          // Resume only the unstarted tail of this pass, never earlier failures.
          setPause(new Set(pending.slice(index).map(file => file.location)));
          break;
        }
        if (download && !isLocalFilename(item.name)) {
          update(item.location, "failed", "파일 이름을 그대로 저장할 수 없습니다. 개별 다운로드에서 저장 이름을 지정하세요.");
          continue;
        }
        setHasNext(index < pending.length - 1);
        update(item.location, "running", undefined, item.received);
        const outcome = await runItem(item, request);
        transfer.clearFeedback();
        if (outcome.status === "saved") {
          update(item.location, "saved", [outcome.saved_as && `저장 이름 · ${outcome.saved_as}`,
            outcome.resumed_from && `${numbers.format(BigInt(outcome.resumed_from))} B 지점부터 이어받았습니다.`,
            outcome.warning, outcome.audit_warning].filter(Boolean).join(" "), undefined, paired ? outcome.sha256 : undefined);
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
            ? await invoke<boolean>("ftp_queue_connected", { id: queueId }).catch(() => false)
            : (await invoke<QueueHealth>("sftp_queue_health", { id: queueId, location: remoteDirectory }).catch(() => null))?.connected;
          if (!connected) setDisconnectedId(queueId);
          break;
        } else if (ftp) {
          const unconfirmed = outcome.status === "unconfirmed";
          update(item.location, unconfirmed ? "unconfirmed" : "failed", outcome.error);
          const connected = await invoke<boolean>("ftp_queue_connected", { id: queueId }).catch(() => false);
          if (!connected) setDisconnectedId(queueId);
          if (unconfirmed || !connected) break;
        } else {
          const health = await invoke<QueueHealth>("sftp_queue_health", { id: queueId, location: remoteDirectory })
            .catch(() => null);
          const publicationUnknown = outcome.status === "unconfirmed" || (!download && !("beforeTransfer" in outcome)
            && (!health?.publication_state_available || Boolean(health.unconfirmed_path)));
          if (publicationUnknown) {
            const path = health?.unconfirmed_path;
            update(item.location, "unconfirmed", [path && `원격 저장 경로 · ${path}`, outcome.error].filter(Boolean).join(" "));
          } else {
            update(item.location, "failed", outcome.error);
          }
          if (!health?.connected) {
            setDisconnectedId(queueId);
            break;
          }
          if (publicationUnknown) break;
          if (paired && !request.stop) {
            // Only the destination should consume any unconfirmed publication.
            const sourceReady = await invoke("verify_sftp_queue_reconnection", {
              id: queue.from.id, identity: queue.sourceIdentity, location: queue.from.location,
            }).then(() => true, () => false);
            if (!sourceReady) {
              setDisconnectedId(queueId);
              break;
            }
          }
        }
      }
    } catch (cause) {
      setError(String(cause));
    } finally {
      run.current = null;
      setPause(value => value === "requested" ? null : value);
      setRunning(false);
      setStopping(false);
      if (paired) setConfirmation("");
    }
  }

  function close() {
    // A remote listing holds the same session lock as the next transfer.
    if ((completed || unconfirmed) && (download || !disconnected)) onFilesSaved();
    onClose();
  }

  function togglePause() {
    const request = run.current;
    if (!request || request.stop || !hasNext) return;
    request.pause = !request.pause;
    setPause(request.pause ? "requested" : null);
  }

  function stop() {
    if (!run.current) return;
    run.current.stop = true;
    setStopping(true);
    void transfer.cancel();
  }

  return <><Dialog title={paired ? "SFTP 서버 간 일괄 복사" : `파일 일괄 ${action}`}
    className={paired ? "sftp-queue-dialog sftp-pair-queue" : "sftp-queue-dialog"} busy={running || choosing || reconnecting} onClose={close}>
    <form onSubmit={event => void start(event)}>
      <div className="sftp-queue-body">
      <div className="sftp-queue-location">
        {paired ? <dl className="sftp-queue-servers">
          <div><dt>원본 폴더</dt><dd><SftpFolderLabel folder={queue.from} /><code dir="auto">{queue.from.path}</code></dd></div>
          <div><dt>대상 폴더</dt><dd><SftpFolderLabel folder={queue.to} /><code dir="auto">{destination.path}</code></dd></div>
        </dl> : <>
        <p className="form-note">{queue.target}</p>
        {queue.kind === "download" ? <label className="field">로컬 저장 폴더<span className="file-input">
          <input value={folder} required disabled={running || !!paused || completed > 0 || canResume || choosing || reconnecting} onChange={event => setFolder(event.target.value)}
            placeholder="기존 폴더의 절대 경로" />
          <button type="button" className="secondary small" disabled={running || !!paused || completed > 0 || canResume || choosing || reconnecting} onClick={() => void chooseFolder()}>폴더 선택</button>
        </span></label> : <p className="form-note">원격 저장 폴더 <strong>{destination.path}</strong></p>}
        </>}
        {ftp ? <p className="form-note">{download ? "같은 이름의 로컬 파일은 보존합니다." : "서버가 업로드 파일마다 고유 이름을 할당합니다."}</p> : <div className="field sftp-queue-policy">
          <label htmlFor={collisionId}>이름 충돌 시</label>
          <select id={collisionId} value={collision} disabled={running || !!paused || reconnecting || canResume || !remaining}
            onChange={event => setCollision(event.target.value as CollisionPolicy)}>
            <option value="error">실패로 표시</option>
            <option value="skip">건너뛰기</option>
            <option value="rename">새 이름으로 저장</option>
            <option value="match_metadata">크기·수정 시각이 같으면 건너뛰기</option>
            <option value="match_sha256">SHA-256이 같으면 건너뛰기</option>
            {!paired && <option value="overwrite">검토 후 덮어쓰기</option>}
          </select>
        </div>}
        {paired && <p className="form-note">{collision === "match_metadata"
          ? "크기와 수정 시각만 비교합니다. 내용까지 확인하려면 SHA-256을 선택하세요."
          : collision === "match_sha256" ? "같은 이름의 파일은 각각 16 MiB까지 비교합니다. 내용이 다르면 실패로 표시합니다."
          : "기존 파일은 덮어쓰지 않습니다. 새 파일은 SHA-256으로 검증한 뒤 저장합니다."}</p>}
        {production && remaining && !disconnected && pairValid && <label className="field sftp-queue-confirmation">운영 환경 확인
          <input ref={approval} aria-label="운영 환경 확인" placeholder="PROD 입력" spellCheck={false} autoComplete="off"
            required disabled={running} value={confirmation} onChange={event => setConfirmation(event.target.value)} />
        </label>}
        {!paired && !!queue.ignoredLocalItems && <p className="form-note">
          {numbers.format(queue.ignoredLocalItems)}개 항목은 일반 파일이 아니거나 접근할 수 없어 제외했습니다.
        </p>}
      </div>
      <ul ref={list} className="sftp-queue-list" aria-label="전송 파일">
        {items.map(item => <li key={item.location} data-status={item.status}>
          <strong dir="auto">{item.name}</strong>
          <span>{stateText[item.status]}</span>
          {item.source?.size != null && <small>{numbers.format(BigInt(item.source.size))} B</small>}
          {item.message && <p>{item.message}</p>}
          {item.sha256 && <details><summary>SHA-256</summary><code>{item.sha256}</code></details>}
        </li>)}
      </ul>
      </div>
      <div className="sftp-queue-footer">
        {current && <p className="sftp-queue-current">{current.name}</p>}
        {checking && <p className="form-note" role="status">덮어쓸 파일의 SHA-256을 확인하는 중…</p>}
        <SftpTransferStatus transfer={transfer} />
        {stopping && <p className="form-note" role="status">현재 항목을 정리한 뒤 대기 중인 전송을 멈춥니다.</p>}
        {!stopping && pause === "requested" && <p className="form-note" role="status">현재 파일을 처리한 뒤 일시정지합니다.</p>}
        {paused && pairValid && <p className="form-note" role="status">파일 {paused.size}개를 남기고 일시정지했습니다. 창을 닫으면 대기열이 사라집니다.</p>}
        {paired && (!pairValid || disconnected) && <p className="form-error" role="alert">
          양쪽 연결과 폴더를 확인할 수 없습니다. 결과를 확인하고 남은 파일을 다시 선택하세요.</p>}
        {!paired && disconnected && <p className="form-error" role="alert">{protocol} 응답이 끊겼습니다. {canResume
          ? "다시 연결한 뒤 보관한 부분을 확인하고 이어받을 수 있습니다."
          : "다시 연결한 뒤 남은 파일을 처음부터 전송할 수 있습니다."}</p>}
        {disconnectedId && !disconnected && <p className="form-note" role="status">원래 {protocol} 대상에 다시 연결했습니다.</p>}
        {unconfirmed > 0 && <p className="form-note">저장 미확인 파일은 재전송에서 제외됩니다. 원격 폴더에서 저장 결과를 확인하세요.</p>}
        {notice && <p className="form-note" role="status">{notice}</p>}
        {error && <p className="form-error" role="alert">{error}</p>}
        <div className="sftp-queue-actions">
          <p className="form-note" role="status">{items.length}개 · 완료 {completed}개{skipped > 0 && ` · 건너뜀 ${skipped}개`}{failed > 0 && ` · 실패 ${failed}개`}{unconfirmed > 0 && ` · 저장 미확인 ${unconfirmed}개`}</p>
          {running ? <div className="sftp-queue-controls">
            {hasNext && <button type="button" className="secondary small" title="현재 파일을 처리한 뒤 일시정지"
              disabled={stopping} onClick={togglePause}>{pause === "requested" ? "일시정지 취소" : "일시정지"}</button>}
            <button type="button" className="secondary small" disabled={stopping} onClick={stop}>전송 중지</button>
          </div>
            : disconnected && onReconnect ? <button type="button" className="primary small" disabled={reconnecting || choosing} onClick={onReconnect}>
              {reconnecting ? `${protocol} 연결 중…` : `${protocol} 다시 연결`}
            </button> : remaining && !disconnected && pairValid ? <button type="submit" ref={submit} className="primary small" disabled={choosing || !ready}>
              {paused ? "전송 재개" : started ? "남은 파일 전송" : `${action} 시작`}
            </button> : <button type="button" className="secondary small" onClick={close}>확인</button>}
        </div>
      </div>
    </form>
  </Dialog>
    {!paired && review && <SftpOverwriteDialog key={review.token} review={review} direction={queue.kind} onDecide={decideOverwrite} />}
  </>;
}
