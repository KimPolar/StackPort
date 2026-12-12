import { useRef, useState, type FormEvent } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Dialog } from "./Dialog";
import { PostgresBackupDialog, type PostgresBackupReport } from "./PostgresBackupDialog";
import type { SchemaSyncPreview } from "./SchemaSyncReviewForm";
import type { ModelPostgresConnection } from "./schemaModelNavigation";

export type PostgresModelSyncReport = { objects: number; columns: number; tables: number; indexes: number; audit_warning: boolean };

export function PostgresModelSyncReview({ review, connection, schema, schemaName, indexImpact, unavailable, onBusy, onApplied, onClose }: {
  review: SchemaSyncPreview; connection: ModelPostgresConnection; schema: number | null; schemaName?: string; indexImpact: string;
  unavailable: boolean; onBusy: (value: boolean) => void;
  onApplied: (report: PostgresModelSyncReport, backup?: string) => Promise<void>; onClose: () => void;
}) {
  const [confirmed, setConfirmed] = useState(false);
  const [production, setProduction] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [failed, setFailed] = useState(false);
  const [backupOpen, setBackupOpen] = useState(false);
  const [backup, setBackup] = useState<PostgresBackupReport | null>(null);
  const pending = useRef(false);
  const canApply = !failed && !unavailable && !busy && confirmed && (!review.requires_production_confirmation || production === "PROD");

  function setWorking(value: boolean) { setBusy(value); onBusy(value); }

  async function apply(event: FormEvent) {
    event.preventDefault();
    if (!canApply || pending.current) return;
    pending.current = true;
    setWorking(true);
    setError("");
    try {
      const report = await invoke<PostgresModelSyncReport>("apply_postgres_model_sync", { id: connection.id, token: review.token, confirmed, production });
      await onApplied(report, backup?.path);
    } catch (cause) { setError(String(cause)); setFailed(true); }
    finally { pending.current = false; setWorking(false); }
  }

  return <Dialog title="PostgreSQL 모델 변경 적용" className="model-ddl-preview" busy={busy} onClose={onClose}>
    <div className="schema-compare-body">
      <form className="schema-sync-review" onSubmit={event => void apply(event)}>
        <p className="form-note">대상 연결 {connection.name} · {connection.environment} · {connection.profile.settings.database}</p>
        <p className="form-note">선택한 테이블 {review.objects.length}개 · {review.objects.join(", ")}</p>
        <p className="form-note">변경할 기존 테이블의 잠금을 확보한 뒤 한 트랜잭션에서 적용하고 검증합니다. 기본값 변경은 이후 입력에 적용됩니다.</p>
        {indexImpact && <p className="form-note">{indexImpact} · 적용하는 동안 대상 테이블의 읽기와 쓰기가 대기할 수 있습니다.</p>}
        <pre aria-label="적용할 SQL" tabIndex={0}>{review.sql}</pre>
        <button type="button" className="secondary small" disabled={busy || unavailable} onClick={() => setBackupOpen(true)}>사전 백업</button>
        {backup && <p className="form-note">백업 저장 · {backup.path}</p>}
        <label className="files-check"><input type="checkbox" checked={confirmed} disabled={busy || unavailable}
          onChange={event => setConfirmed(event.target.checked)} />대상 연결과 적용할 SQL을 검토했습니다.</label>
        {review.requires_production_confirmation && <label className="field">운영 환경 확인
          <input value={production} placeholder="PROD" disabled={busy || unavailable} onChange={event => setProduction(event.target.value)} />
        </label>}
        {unavailable && <p className="form-error" role="alert">PostgreSQL에 다시 연결하고 비교하세요.</p>}
        {error && <p className="form-error" role="alert">{error}</p>}
        {busy && <p className="form-note" role="status">PostgreSQL 변경을 처리하고 있습니다…</p>}
        <div className="dialog-actions">
          <button type="button" className="secondary" disabled={busy} onClick={onClose}>비교로 돌아가기</button>
          <button type="submit" className="primary" disabled={!canApply}>선택한 변경 적용</button>
        </div>
      </form>
    </div>
    {backupOpen && <PostgresBackupDialog id={connection.id} profile={connection.profile}
      target={schema === null ? { selection: { kind: "database" }, label: "전체 데이터베이스" }
        : { selection: { kind: "schema", schema }, label: schemaName ?? "선택한 스키마" }}
      connection={connection.name} environment={connection.environment}
      source={`${connection.profile.settings.host} / ${connection.profile.settings.database}`}
      unavailable={unavailable ? "PostgreSQL에 다시 연결하세요." : ""}
      onBusy={setWorking} onClose={() => setBackupOpen(false)} onDone={report => { setBackup(report); setBackupOpen(false); }} />}
  </Dialog>;
}
