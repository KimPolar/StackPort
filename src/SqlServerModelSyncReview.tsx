import { useRef, useState, type FormEvent } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Dialog } from "./Dialog";
import type { SchemaSyncPreview } from "./SchemaSyncReviewForm";
import type { ModelSqlServerConnection } from "./schemaModelNavigation";
import { SqlServerBackupDialog } from "./SqlServerBackupDialog";

export type SqlServerModelSyncReport = { objects: number; status: "succeeded" | "unconfirmed"; audit_warning: boolean };

export function SqlServerModelSyncReview({ review, connection, database, indexImpact, unavailable, onBusy, onApplied, onClose }: {
  review: SchemaSyncPreview; connection: ModelSqlServerConnection; database: string; indexImpact: string;
  unavailable: boolean; onBusy: (value: boolean) => void;
  onApplied: (report: SqlServerModelSyncReport, backup: string) => Promise<void>; onClose: () => void;
}) {
  const pending = useRef(false);
  const [confirmed, setConfirmed] = useState(false);
  const [production, setProduction] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [backupOpen, setBackupOpen] = useState(false);
  const [backup, setBackup] = useState("");
  const canApply = !error && !unavailable && !busy && confirmed && (!review.requires_production_confirmation || production === "PROD");

  async function apply(event: FormEvent) {
    event.preventDefault();
    if (!canApply || pending.current) return;
    pending.current = true;
    setBusy(true);
    onBusy(true);
    try {
      const report = await invoke<SqlServerModelSyncReport>("apply_sql_server_model_sync", { id: connection.id, token: review.token, confirmed, production });
      await onApplied(report, backup);
    } catch (cause) { setError(String(cause)); }
    finally { pending.current = false; setBusy(false); onBusy(false); }
  }

  return <Dialog title="SQL Server 모델 변경 적용" className="model-ddl-preview" busy={busy} onClose={onClose}>
    <div className="schema-compare-body">
      <form className="schema-sync-review" onSubmit={event => void apply(event)}>
        <p className="form-note">대상 연결 {connection.name} · {connection.environment} · {database}</p>
        <p className="form-note">변경할 테이블 {review.objects.length}개 · {review.objects.join(", ")}</p>
        <p className="form-note">대상 구조를 다시 확인하고 한 트랜잭션에서 적용합니다. 적용 중 기존 테이블의 읽기와 쓰기가 대기할 수 있습니다. 기본값 변경은 이후 입력에 적용됩니다.</p>
        {indexImpact && <p className="form-note">{indexImpact}</p>}
        <pre aria-label="적용할 SQL" tabIndex={0}>{review.sql}</pre>
        <button type="button" className="secondary small" disabled={busy || unavailable} onClick={() => setBackupOpen(true)}>사전 백업</button>
        {backup && <p className="form-note">백업 저장 · {backup}</p>}
        <label className="files-check"><input type="checkbox" checked={confirmed} disabled={busy || unavailable}
          onChange={event => setConfirmed(event.target.checked)} />대상 연결과 적용할 SQL을 검토했습니다.</label>
        {review.requires_production_confirmation && <label className="field">운영 환경 확인
          <input value={production} placeholder="PROD" autoComplete="off" disabled={busy || unavailable} onChange={event => setProduction(event.target.value)} />
        </label>}
        {unavailable && <p className="form-error" role="alert">SQL Server에 다시 연결하고 비교하세요.</p>}
        {error && <p className="form-error" role="alert">{error}</p>}
        {busy && <p className="form-note" role="status">SQL Server 변경을 처리하고 있습니다…</p>}
        <div className="dialog-actions">
          <button type="button" className="secondary" disabled={busy} onClick={onClose}>비교로 돌아가기</button>
          <button type="submit" className="primary" disabled={!canApply}>선택한 변경 적용</button>
        </div>
      </form>
    </div>
    {backupOpen && <SqlServerBackupDialog id={connection.id} server={connection.name} database={database}
      environment={connection.environment} onBusy={onBusy} onBackup={setBackup} onClose={() => setBackupOpen(false)} />}
  </Dialog>;
}
