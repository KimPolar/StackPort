import { useEffect, useId, useLayoutEffect, useRef, useState, type FormEvent } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Dialog } from "./Dialog";

type ReviewedItem = { path: string } & (
  { status: "ready"; directory: boolean; bytes: string | null } | { status: "blocked"; reason: string }
);
type AppliedItem = { path: string } & (
  { status: "deleted" | "skipped" } | { status: "failed" | "unknown"; reason: string }
);
export type BatchDeletePreview = {
  token: string | null;
  parent: string;
  items: ReviewedItem[];
  production: boolean;
  expires_seconds: number;
};
export type BatchDeleteSelection = {
  id: string;
  target: string;
  parent: string;
  names: string[];
  result: Promise<{ preview: BatchDeletePreview } | { error: string }>;
};
type BatchDeleteReport = { items: AppliedItem[]; audit_warning: string | null };

export const maxSftpBatchDeleteItems = 64;
const numbers = new Intl.NumberFormat("ko-KR");
const statusLabel = { deleted: "삭제 확인", failed: "실패", unknown: "결과 미확인", skipped: "실행 안 함" };

export function SftpBatchDeleteDialog({ selection, onClose, onApplied, onExitGuard }: {
  selection: BatchDeleteSelection;
  onClose: () => void;
  onApplied: () => void;
  onExitGuard: (guard: (() => void) | null) => void;
}) {
  const impact = useId();
  const cancel = useRef<HTMLButtonElement>(null);
  const running = useRef(false);
  const [result, setResult] = useState<Awaited<BatchDeleteSelection["result"]> | null>(null);
  const [report, setReport] = useState<BatchDeleteReport | null>(null);
  const [busy, setBusy] = useState(false);
  const [attempted, setAttempted] = useState(false);
  const [approval, setApproval] = useState("");
  const [error, setError] = useState("");
  const [exitNotice, setExitNotice] = useState(false);
  const preview = result && "preview" in result ? result.preview : null;
  const canDelete = Boolean(preview?.token && !attempted && (!preview.production || approval === "PROD"));
  const deleted = report?.items.filter(item => item.status === "deleted").length;
  const reviewError = result && "error" in result ? result.error : "";
  const message = error || reviewError;

  useEffect(() => {
    let open = true;
    void selection.result.then(value => { if (open) setResult(value); });
    return () => { open = false; };
  }, [selection.result]);

  useLayoutEffect(() => {
    if (!busy) return;
    onExitGuard(() => setExitNotice(true));
    return () => onExitGuard(null);
  }, [busy, onExitGuard]);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!preview?.token || !canDelete || running.current) return;
    running.current = true;
    setBusy(true);
    setAttempted(true);
    try {
      const applied = await invoke<BatchDeleteReport>("delete_sftp_batch", {
        id: selection.id, token: preview.token, confirmation: approval,
      });
      setReport(applied);
      onApplied();
    } catch (reason) {
      setError(String(reason));
    } finally {
      running.current = false;
      setBusy(false);
    }
  }

  return <Dialog title="원격 항목 일괄 삭제" className="sftp-batch-delete-dialog" role="alertdialog"
    describedBy={impact} busy={busy} initialFocus={cancel} onClose={onClose}>
    <form onSubmit={event => void submit(event)} aria-busy={busy}>
      <div className="sftp-batch-delete-context">
        <p className="form-note"><strong>{selection.target}</strong><br /><code>{preview?.parent ?? selection.parent}</code></p>
        <p className="form-note" id={impact}>{report
          ? `${report.items.length}개 중 ${deleted}개의 삭제를 확인했습니다.`
          : `선택한 파일과 빈 폴더 ${selection.names.length}개의 영구 삭제를 검토합니다.`}</p>
      </div>
      <ul className="sftp-queue-list" aria-label={report ? "일괄 삭제 결과" : "일괄 삭제 대상"}>
        {report ? report.items.map(item => <li key={item.path} data-status={item.status}>
          <strong><bdi>{item.path}</bdi></strong><span>{statusLabel[item.status]}</span>
          {"reason" in item && <p>{item.reason}</p>}
        </li>) : preview ? preview.items.map(item => <li key={item.path} data-status={item.status === "blocked" ? "failed" : undefined}>
          <strong><bdi>{item.path}</bdi></strong>
          <span>{item.status === "blocked" ? "검토 필요" : item.directory ? "빈 폴더" : item.bytes === null ? "파일" : `${numbers.format(BigInt(item.bytes))} B`}</span>
          {item.status === "blocked" && <p>{item.reason}</p>}
        </li>) : selection.names.map((name, index) => <li key={index}><strong><bdi>{name}</bdi></strong></li>)}
      </ul>
      <div className="sftp-batch-delete-footer">
        {!result && <p className="form-note" role="status">원격 항목을 확인하는 중…</p>}
        {preview && !preview.token && <p className="form-error" role="alert">검토가 필요한 항목이 있습니다. 선택을 수정한 뒤 다시 확인하세요.</p>}
        {message && <p className="form-error" role="alert">{message}</p>}
        {report?.audit_warning && <p className="form-error" role="alert">{report.audit_warning}</p>}
        {exitNotice && busy && <p className="form-note" role="status">일괄 삭제 결과를 확인한 뒤 앱을 닫을 수 있습니다.</p>}
        {preview?.token && !attempted && <p className="form-note">확인은 {preview.expires_seconds / 60}분 동안 유효합니다.</p>}
        {preview?.token && preview.production && !report && <label className="field">운영 환경 삭제 확인
          <input required value={approval} maxLength={4} placeholder="PROD" autoComplete="off"
            disabled={busy || attempted} onChange={event => setApproval(event.target.value)} />
        </label>}
        <div className="dialog-actions">
          <button type="button" ref={cancel} className="secondary" disabled={busy}
            onClick={event => event.currentTarget.closest("dialog")?.close()}>{attempted ? "결과 닫기" : "취소"}</button>
          {!report && <button type="submit" className="danger" disabled={!canDelete || busy}>
            {busy ? "삭제 중…" : "영구 삭제"}
          </button>}
        </div>
      </div>
    </form>
  </Dialog>;
}
