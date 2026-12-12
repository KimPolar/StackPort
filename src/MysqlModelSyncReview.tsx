import { useRef, useState, type FormEvent } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Dialog } from "./Dialog";
import { MysqlBackupDialog } from "./MysqlBackupDialog";
import type { SchemaSyncPreview } from "./SchemaSyncReviewForm";
import type { ModelMysqlConnection } from "./schemaModelNavigation";

export type MysqlModelSyncReport = {
  tables: { table: string; state: "applied" | "partial" | "rejected" | "unverified" | "skipped"; detail: string | null }[];
  audit_warning: boolean;
};
export type MysqlModelSyncPreview = SchemaSyncPreview & { created_tables: number; index_tables: number; implicit_index_drops: string[] };

export function MysqlModelSyncReview({ review, connection, database, indexImpact, unavailable, onBusy, onApplied, onClose }: {
  review: MysqlModelSyncPreview; connection: ModelMysqlConnection; database: string; indexImpact: string; unavailable: boolean;
  onBusy: (busy: boolean) => void; onApplied: (report: MysqlModelSyncReport) => Promise<void>; onClose: () => void;
}) {
  const [confirmed, setConfirmed] = useState(false);
  const [production, setProduction] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [backupOpen, setBackupOpen] = useState(false);
  const pending = useRef(false);
  const engine = connection.engine === "maria_db" ? "MariaDB" : "MySQL";
  const canApply = !busy && !error && !unavailable && confirmed && (!review.requires_production_confirmation || production === "PROD");

  async function apply(event: FormEvent) {
    event.preventDefault();
    if (!canApply || pending.current) return;
    pending.current = true;
    setBusy(true);
    onBusy(true);
    try {
      const report = await invoke<MysqlModelSyncReport>("apply_mysql_model_sync", { id: connection.id, token: review.token, confirmed, production });
      await onApplied(report);
    } catch (cause) { setError(String(cause)); }
    finally { pending.current = false; setBusy(false); onBusy(false); }
  }

  return <Dialog title={`${engine} 모델 변경 적용`} className="model-ddl-preview" busy={busy} onClose={onClose}>
    <div className="schema-compare-body">
      <form className="schema-sync-review" onSubmit={event => void apply(event)}>
        <p className="form-note">대상 연결 {connection.name} · {connection.environment} · {database}</p>
        <p className="form-note">선택한 테이블 {review.objects.length}개 · {review.objects.join(", ")}</p>
        {review.created_tables > 0 && <p className="form-note">새 테이블 {review.created_tables}개를 만든 뒤 외래 키를 추가합니다.</p>}
        {review.created_tables + review.index_tables < review.objects.length && <p className="form-note">열만 변경하는 테이블에는 INSTANT 방식을 사용합니다. 새 열은 기존 행에서 NULL로 읽힙니다.</p>}
        {indexImpact && <p className="form-note">{indexImpact} · 해당 테이블을 잠근 뒤 테이블당 한 SQL 문을 INPLACE 방식으로 실행합니다.</p>}
        {review.implicit_index_drops.length > 0 && <div className="form-note">
          기존 외래 키 보조 인덱스를 서버가 정리할 수 있습니다.
          <ul>{review.implicit_index_drops.map(index => <li key={index}>{index}</li>)}</ul>
        </div>}
        <p className="form-note">SQL 문마다 변경이 확정됩니다. 중간에 실패하면 앞서 완료한 변경은 유지됩니다.</p>
        <pre aria-label="적용할 SQL" tabIndex={0}>{review.sql}</pre>
        <button type="button" className="secondary small" disabled={busy || unavailable} onClick={() => setBackupOpen(true)}>사전 백업</button>
        <label className="files-check"><input type="checkbox" checked={confirmed} disabled={busy || unavailable}
          onChange={event => setConfirmed(event.target.checked)} />대상 연결과 적용할 SQL을 검토했습니다.</label>
        {review.requires_production_confirmation && <label className="field">운영 환경 확인
          <input value={production} placeholder="PROD" disabled={busy || unavailable} onChange={event => setProduction(event.target.value)} />
        </label>}
        {unavailable && <p className="form-error" role="alert">{engine}에 다시 연결하고 비교하세요.</p>}
        {error && <p className="form-error" role="alert">{error}</p>}
        {busy && <p className="form-note" role="status">{engine} 변경을 처리하고 있습니다…</p>}
        <div className="dialog-actions">
          <button type="button" className="secondary" disabled={busy} onClick={onClose}>비교로 돌아가기</button>
          <button type="submit" className="primary" disabled={!canApply}>선택한 변경 적용</button>
        </div>
      </form>
    </div>
    {backupOpen && <MysqlBackupDialog id={connection.id} engine={engine} target={{ database, table: null }}
      connection={connection.name} environment={connection.environment} onBusy={onBusy} onClose={() => setBackupOpen(false)} />}
  </Dialog>;
}
