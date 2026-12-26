import { useRef, useState, type FormEvent } from "react";
import { invoke } from "@tauri-apps/api/core";
import { TriangleAlert } from "lucide-react";
import { Dialog } from "./Dialog";
import { OracleDataPumpDialog } from "./OracleDataPumpDialog";
import type { SchemaSyncPreview } from "./SchemaSyncReviewForm";
import { modelEngines } from "./schemaModel";
import type { ModelOracleConnection, ModelSnowflakeConnection } from "./schemaModelNavigation";

export type StatementModelSyncPreview = SchemaSyncPreview & { statements: number };
export type StatementModelSyncReport = { statements: {
  position: number; table: string; member?: string | null; operation: string;
  status: "applied" | "rejected" | "unconfirmed" | "skipped"; detail: string | null;
}[]; audit_warning: boolean };
export type StatementReview = {
  plan: StatementModelSyncPreview; schema: string; impact: string;
} & ({ engine: "oracle"; connection: ModelOracleConnection } | { engine: "snowflake"; connection: ModelSnowflakeConnection });

export function StatementModelSyncReview({ review, unavailable, onBusy, onFinished, onClose }: {
  review: StatementReview;
  unavailable: boolean; onBusy: (busy: boolean) => void;
  onFinished: (result: StatementModelSyncReport | { error: string }) => Promise<void>; onClose: () => void;
}) {
  const { engine, connection, schema, impact, plan } = review;
  const name = modelEngines[engine];
  const database = engine === "snowflake" ? connection.database : connection.service;
  const pending = useRef(false);
  const [confirmed, setConfirmed] = useState(false);
  const [production, setProduction] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [backupOpen, setBackupOpen] = useState(false);
  const requiresProduction = plan.requires_production_confirmation || connection.environment === "PROD";
  const tooMany = engine === "snowflake" && plan.statements > 64;
  const canApply = !busy && !unavailable && !error && !backupOpen && !tooMany && confirmed
    && (!requiresProduction || production === "PROD");

  async function apply(event: FormEvent) {
    event.preventDefault();
    if (!canApply || pending.current) return;
    pending.current = true;
    setBusy(true);
    onBusy(true);
    try {
      const command = engine === "snowflake" ? "apply_snowflake_model_sync" : "apply_oracle_model_sync";
      const result = await invoke<StatementModelSyncReport>(command, { id: connection.id, token: plan.token, confirmed, production })
        .catch(cause => ({ error: String(cause) }));
      if (engine === "oracle" && "error" in result) setError(result.error);
      else await onFinished(result);
    }
    finally { pending.current = false; setBusy(false); onBusy(false); }
  }

  return <Dialog title={name + " 모델 변경 적용"} className="model-ddl-preview" busy={busy} onClose={onClose}>
    <div className="schema-compare-body">
      <form className="schema-sync-review model-sync-review" onSubmit={event => void apply(event)}>
        <dl className="model-sync-target">
          <div><dt>대상 연결 <span className={"environment " + connection.environment.toLowerCase()}>{connection.environment}</span></dt>
            <dd>{connection.name}</dd></div>
          <div><dt>{engine === "snowflake" ? "데이터베이스" : "서비스"}</dt><dd>{database}</dd></div>
          <div><dt>스키마</dt><dd>{schema}</dd></div>
          <div><dt>테이블</dt><dd className="model-sync-tables">{plan.objects.join(", ")}</dd></div>
        </dl>
        <div>
          <div className="model-sync-heading">
            <h3>적용할 SQL</h3>
            <span>테이블 {plan.objects.length}개 · DDL {plan.statements}문</span>
            {impact && <span className="model-sync-impact">{impact}</span>}
          </div>
          <pre aria-label="적용할 SQL" tabIndex={0}>{plan.sql}</pre>
        </div>
        <div className="model-sync-warning">
          <TriangleAlert size={15} aria-hidden />
          <p>DDL은 문장마다 확정됩니다. 중간에 실패해도 앞서 적용한 변경은 유지됩니다.
            {engine === "snowflake" && <span>적용 전에 Snowflake에서 데이터를 백업하고 복구 방법을 확인하세요.</span>}</p>
          {engine === "oracle" && <button type="button" className="secondary small" disabled={busy || unavailable}
            onClick={() => setBackupOpen(true)}>사전 백업</button>}
        </div>
        <div className="model-sync-confirm">
          <label className="files-check"><input type="checkbox" checked={confirmed} disabled={busy || unavailable}
            onChange={event => setConfirmed(event.target.checked)} />대상 스키마와 적용할 SQL을 검토했습니다.</label>
          {requiresProduction && <label className="field">운영 환경 확인
            <input value={production} placeholder="PROD" autoComplete="off" disabled={busy || unavailable} onChange={event => setProduction(event.target.value)} />
          </label>}
        </div>
        {unavailable && <p className="form-error" role="alert">{name}에 다시 연결하고 비교하세요.</p>}
        {tooMany && <p className="form-error" role="alert">Snowflake DDL은 한 번에 최대 64문까지 적용할 수 있습니다.</p>}
        {error && <p className="form-error" role="alert">{error}</p>}
        {busy && <p className="form-note" role="status">{name} 변경을 적용하고 카탈로그를 확인하는 중입니다…</p>}
        <div className="dialog-actions">
          <button type="button" className="secondary" disabled={busy} onClick={onClose}>비교로 돌아가기</button>
          <button type="submit" className="primary" disabled={!canApply}>선택한 변경 적용</button>
        </div>
      </form>
    </div>
    {engine === "oracle" && backupOpen && <OracleDataPumpDialog id={connection.id} server={connection.name} database={connection.service}
      environment={connection.environment} exportOnly onBusy={onBusy} onClose={() => setBackupOpen(false)} />}
  </Dialog>;
}

const statementApplyState = { applied: "확정 및 확인", rejected: "실행 거부", unconfirmed: "확정 여부 확인 필요", skipped: "실행하지 않음" };

export function StatementModelSyncResult({ report }: {
  report: StatementModelSyncReport & { engine: StatementReview["engine"] };
}) {
  const title = modelEngines[report.engine] + " 변경 적용 결과";
  const summary = Object.entries(statementApplyState).flatMap(([status, label]) => {
    const count = report.statements.filter(step => step.status === status).length;
    return count ? [`${label} ${count}문`] : [];
  });
  const unconfirmed = report.engine === "snowflake" ? report.statements.filter(step => step.status === "unconfirmed") : [];
  const checkIndex = unconfirmed.some(step => step.operation === "보조 인덱스 생성");
  return <section className="model-compare-export model-sync-result" aria-label={title}>
    <div className="model-sync-heading">
      <h3>{title}</h3>
      <p role="status"><span>{summary.join(" · ")}</span></p>
    </div>
    <details open={report.statements.some(step => step.status !== "applied")}>
      <summary>문장별 결과</summary>
      <ol tabIndex={0} aria-label="문장별 결과">
        {report.statements.map(step => <li key={step.position} value={step.position}>
          <div className="model-sync-step">
            <strong><bdi>{step.table}</bdi>{step.member && <> › <bdi>{step.member}</bdi></>}</strong>
            <span>{step.operation}</span>
            <span className="model-sync-state" data-state={step.status}>{statementApplyState[step.status]}</span>
            {step.detail && <span className="model-sync-detail">{step.detail}</span>}
          </div>
        </li>)}
      </ol>
    </details>
    {(unconfirmed.length > 0 || report.audit_warning) && <div className="model-sync-warning">
      <TriangleAlert size={15} aria-hidden />
      <div>
        {unconfirmed.length > 0 && <p>실제 적용 여부를 확인한 뒤 남은 변경만 선택하세요.
          {checkIndex && " 하이브리드 인덱스가 생성 중이면 SHOW INDEXES로 상태를 확인하세요."}</p>}
        {report.audit_warning && <p role="status">일부 적용 기록을 저장하지 못했습니다.</p>}
      </div>
    </div>}
  </section>;
}
