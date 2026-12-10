import { useId, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";

export type SchemaSyncPreview = { token: string; objects: string[]; sql: string; requires_production_confirmation: boolean };
export type SchemaSyncReport = { objects: number; backup_path: string; audit_warning: string | null };

export function SchemaSyncReviewForm({ review, target, impact, backup, onBackup, onBack, onBusy, onApplied, backLabel = "비교로 돌아가기" }: {
  review: SchemaSyncPreview; target: string; impact?: string;
  backup: string; onBackup: (path: string) => void; onBack: () => void;
  onBusy: (busy: boolean) => void; onApplied: (report: SchemaSyncReport) => Promise<void>;
  backLabel?: string;
}) {
  const field = useId();
  const pending = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [failed, setFailed] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const [production, setProduction] = useState("");
  const canApply = confirmed && backup.trim() && (!review.requires_production_confirmation || production === "PROD") && !failed;

  async function run(action: () => Promise<void>, apply = false) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    onBusy(true);
    setError("");
    try { await action(); }
    catch (cause) { setError(String(cause)); if (apply) setFailed(true); }
    finally { pending.current = false; setBusy(false); onBusy(false); }
  }

  return <form className="schema-sync-review" onSubmit={event => {
    event.preventDefault();
    if (canApply) void run(async () => {
      await onApplied(await invoke<SchemaSyncReport>("apply_schema_sync", { token: review.token, destination: backup.trim(), confirmed, production }));
    }, true);
  }}>
    <h3>스키마 변경 검토</h3>
    <p className="form-note">대상 연결 {target}</p>
    <p className="form-note">선택한 객체 {review.objects.length}개 · {review.objects.map(name => name || "(빈 이름)").join(", ")}</p>
    {impact && <p className="form-note">{impact}</p>}
    <pre aria-label="적용할 SQL" tabIndex={0}>{review.sql}</pre>
    <div className="field">
      <label htmlFor={field + "-backup"}>대상 사전 백업 경로</label>
      <div className="file-input">
        <input id={field + "-backup"} required value={backup} disabled={busy} onChange={event => onBackup(event.target.value)}
          placeholder="새 .sqlite 파일의 절대 경로" />
        <button type="button" className="secondary" disabled={busy} onClick={() => void run(async () => {
          const folder = await invoke<string | null>("choose_backup_directory");
          if (folder !== null) {
            const separator = /[\\/]$/.test(folder) ? "" : folder.includes("\\") ? "\\" : "/";
            onBackup(folder + separator + "StackPort-before-schema.sqlite");
          }
        })}>폴더 선택</button>
      </div>
    </div>
    <label className="files-check"><input type="checkbox" checked={confirmed} disabled={busy}
      onChange={event => setConfirmed(event.target.checked)} />선택한 대상 백업과 SQL을 검토했습니다.</label>
    {review.requires_production_confirmation && <label className="field">운영 환경 확인
      <input value={production} placeholder="PROD" disabled={busy} onChange={event => setProduction(event.target.value)} />
    </label>}
    {error && <p className="form-error" role="alert">{error}</p>}
    {busy && <p className="form-note" role="status">스키마 변경을 처리하고 있습니다…</p>}
    <div className="dialog-actions">
      <button type="button" className="secondary" disabled={busy} onClick={onBack}>{backLabel}</button>
      <button type="submit" className="primary" disabled={busy || !canApply}>백업 후 적용</button>
    </div>
  </form>;
}
