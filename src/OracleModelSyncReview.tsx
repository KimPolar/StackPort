import { useRef, useState, type FormEvent } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Dialog } from "./Dialog";
import { OracleDataPumpDialog } from "./OracleDataPumpDialog";
import type { SchemaSyncPreview } from "./SchemaSyncReviewForm";
import type { ModelOracleConnection } from "./schemaModelNavigation";

export type OracleModelSyncPreview = SchemaSyncPreview & { statements: number };
export type OracleModelSyncReport = { statements: {
  position: number; table: string; operation: string; status: "applied" | "rejected" | "unconfirmed" | "skipped"; detail: string | null;
}[]; audit_warning: boolean };

export function OracleModelSyncReview({ review, connection, schema, impact, unavailable, onBusy, onApplied, onClose }: {
  review: OracleModelSyncPreview; connection: ModelOracleConnection; schema: string; impact: string;
  unavailable: boolean; onBusy: (busy: boolean) => void;
  onApplied: (report: OracleModelSyncReport) => Promise<void>; onClose: () => void;
}) {
  const pending = useRef(false);
  const [confirmed, setConfirmed] = useState(false);
  const [production, setProduction] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [backupOpen, setBackupOpen] = useState(false);
  const canApply = !busy && !unavailable && !error && !backupOpen && confirmed
    && (!review.requires_production_confirmation || production === "PROD");

  async function apply(event: FormEvent) {
    event.preventDefault();
    if (!canApply || pending.current) return;
    pending.current = true;
    setBusy(true);
    onBusy(true);
    try {
      await onApplied(await invoke<OracleModelSyncReport>("apply_oracle_model_sync", { id: connection.id, token: review.token, confirmed, production }));
    } catch (cause) { setError(String(cause)); }
    finally { pending.current = false; setBusy(false); onBusy(false); }
  }

  return <Dialog title="Oracle 모델 변경 적용" className="model-ddl-preview" busy={busy} onClose={onClose}>
    <div className="schema-compare-body">
      <form className="schema-sync-review" onSubmit={event => void apply(event)}>
        <p className="form-note">대상 {connection.name} · {connection.environment} · {connection.service} · {schema}</p>
        <p className="form-note">테이블 {review.objects.length}개 · DDL {review.statements}문 · {review.objects.join(", ")}</p>
        <p className="form-note">Oracle은 DDL을 문장마다 확정합니다. 후속 문장이 실패해도 이미 확정된 변경은 유지됩니다.</p>
        {impact && <p className="form-note">{impact}</p>}
        <pre aria-label="적용할 SQL" tabIndex={0}>{review.sql}</pre>
        <button type="button" className="secondary small" disabled={busy || unavailable} onClick={() => setBackupOpen(true)}>사전 백업</button>
        <label className="files-check"><input type="checkbox" checked={confirmed} disabled={busy || unavailable}
          onChange={event => setConfirmed(event.target.checked)} />대상 스키마와 적용할 SQL을 검토했습니다.</label>
        {review.requires_production_confirmation && <label className="field">운영 환경 확인
          <input value={production} placeholder="PROD" autoComplete="off" disabled={busy || unavailable} onChange={event => setProduction(event.target.value)} />
        </label>}
        {unavailable && <p className="form-error" role="alert">Oracle에 다시 연결하고 비교하세요.</p>}
        {error && <p className="form-error" role="alert">{error}</p>}
        {busy && <p className="form-note" role="status">Oracle 변경을 적용하고 카탈로그를 확인하는 중입니다…</p>}
        <div className="dialog-actions">
          <button type="button" className="secondary" disabled={busy} onClick={onClose}>비교로 돌아가기</button>
          <button type="submit" className="primary" disabled={!canApply}>선택한 변경 적용</button>
        </div>
      </form>
    </div>
    {backupOpen && <OracleDataPumpDialog id={connection.id} server={connection.name} database={connection.service}
      environment={connection.environment} exportOnly onBusy={onBusy} onClose={() => setBackupOpen(false)} />}
  </Dialog>;
}
