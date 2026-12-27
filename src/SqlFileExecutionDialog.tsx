import { useId, useRef, useState, type FormEvent } from "react";
import { Channel, invoke } from "@tauri-apps/api/core";
import { DatabasePasswordField, useDatabaseCredentials } from "./DatabasePasswordField";
import { Dialog } from "./Dialog";
import { displayFilePath } from "./fileBrowse";
import { useNetworkQueryActivity } from "./networkQueryActivity";
import { OperationsButton } from "./OperationsButton";
import type { PostgresProfile } from "./PostgresWorkspace";
import { fileEncodings, type FileEncoding } from "./structuredFilePreview";
import type { QueryActivity } from "./WorkspaceStatus";

type Progress = { phase: "running" | "committing" | "rolling_back"; bytes_read: string; total_bytes: string; statements: number; line: number };
type Report = { status: "succeeded" | "failed" | "cancelled" | "timed_out";
  transaction: "not_started" | "committed" | "rolled_back" | "cleanup_confirmed" | "none_open" | "unknown";
  statements: number; error: { line: number | null; sql_state?: string | null; code?: number | null; procedure?: string | null; message: string } | null;
  attention?: "not_sent" | "confirmed" | "unconfirmed" | null; server_interrupted?: boolean | null; audit_warning: boolean };
type DirectTarget = { id: string; server: string; database: string | null; name: string; environment: string } & (
  { engine: "mysql"; product: "MySQL" | "MariaDB" } | { engine: "sql_server" }
);
type Target = { engine: "postgres"; id: string; profile: PostgresProfile; server: string }
  | DirectTarget
  | { engine: "sqlite"; profile: { id: string; project_id: string; name: string; path: string; environment: string } };
type Job = { token: string | null; cancelRequested: boolean };
const numbers = new Intl.NumberFormat("ko-KR");
const count = (value: number, unit: string) => `${numbers.format(value)}개 ${unit} 처리`;
const labels: Record<Report["status"], string> = { succeeded: "SQL 파일 실행 완료", failed: "SQL 파일 실행 실패", cancelled: "SQL 파일 실행 중단", timed_out: "SQL 파일 실행 시간 초과" };
const finished: Record<Report["transaction"], string> = {
  committed: "서버에서 COMMIT을 확인했습니다.",
  rolled_back: "서버에서 ROLLBACK을 확인했습니다. 재실행은 파일 처음부터 시작합니다.",
  cleanup_confirmed: "열린 트랜잭션의 롤백을 확인했습니다. 이미 커밋된 변경은 유지됩니다.",
  none_open: "실행 연결에 열린 트랜잭션이 없습니다. 이미 커밋된 변경은 유지됩니다.",
  not_started: "파일의 SQL 실행을 시작하기 전에 중단됐습니다.",
  unknown: "트랜잭션 결과를 확인하지 못했습니다. 대상 데이터를 확인하세요.",
};

export function SqlFileExecutionDialog({ target, unavailable, onBusy, onClose, onApplied, onSqliteActivity }: {
  target: Target; unavailable: string;
  onBusy?: (busy: boolean) => void; onClose: () => void; onApplied?: () => void;
  onSqliteActivity?: (id: string, activity: QueryActivity) => void;
}) {
  const pathId = useId();
  const [path, setPath] = useState("");
  const [encoding, setEncoding] = useState<FileEncoding | "auto">("auto");
  const [confirmed, setConfirmed] = useState(false);
  const [confirmation, setConfirmation] = useState("");
  const [busy, setBusy] = useState(false);
  const [picking, setPicking] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [progress, setProgress] = useState<Progress | null>(null);
  const [report, setReport] = useState<Report | null>(null);
  const [error, setError] = useState("");
  const request = useRef<Job | null>(null);
  const postgres = target.engine === "postgres" ? target : null;
  const mysql = target.engine === "mysql" ? target : null;
  const sqlServer = target.engine === "sql_server" ? target : null;
  const direct = mysql ?? sqlServer;
  const credentials = useDatabaseCredentials("postgres", postgres?.profile ?? null);
  const { name, environment } = target.engine === "postgres" ? target.profile.settings : target.engine === "sqlite" ? target.profile : target;
  const engine = mysql?.product ?? (sqlServer ? "SQL Server" : postgres ? "PostgreSQL" : "SQLite");
  const unit = sqlServer ? "배치" : mysql ? "실행 단위" : "문장";
  const destination = target.engine === "sqlite" ? displayFilePath(target.profile.path)
    : target.engine === "postgres" ? `${target.server} / ${target.profile.settings.database}` : `${target.server} · 시작 DB ${target.database ?? "미선택"}`;
  const production = environment === "PROD";
  const locked = busy || picking;
  const running = busy && progress !== null;
  useNetworkQueryActivity(running, cancelling, target.engine === "sqlite" && onSqliteActivity
    ? { id: target.profile.id, report: onSqliteActivity } : undefined);
  const canRun = !locked && !unavailable && !credentials.clearing && path.trim() && confirmed && (!production || confirmation === "PROD");
  const retryable = report?.transaction === "not_started" || (!direct && report?.transaction === "rolled_back");
  const percentage = progress ? Number(BigInt(progress.bytes_read) * 100n / BigInt(progress.total_bytes)) : 0;

  function changePath(value: string) { setPath(value); setConfirmed(false); }

  async function choosePath() {
    if (locked) return;
    setPicking(true); setError("");
    try {
      const selected = await invoke<string | null>("choose_sql_document_path", { save: false });
      if (selected) changePath(selected);
    } catch (reason) { setError(String(reason)); }
    finally { setPicking(false); }
  }

  async function run(event: FormEvent) {
    event.preventDefault();
    if (!canRun || request.current || report) return;
    const job: Job = { token: null, cancelRequested: false };
    const updates = new Channel<Progress>();
    updates.onmessage = value => { if (request.current === job) setProgress(value); };
    request.current = job;
    setBusy(true); setError(""); setProgress(null); onBusy?.(true);
    try {
      const token = target.engine === "sqlite" ? await invoke<string>("prepare_query") : crypto.randomUUID();
      job.token = token;
      if (job.cancelRequested) await cancelToken(token);
      const input = { path: path.trim(), confirmed, confirmation };
      let result: Report;
      if (target.engine === "postgres") {
        const { password, useSavedPassword } = credentials.take();
        result = await invoke("execute_postgres_sql_file", { id: target.id, request: token, password, useSavedPassword, progress: updates, input });
      } else if (target.engine === "mysql") {
        result = await invoke("execute_mysql_sql_file", { id: target.id, requestId: token, progress: updates, input: { ...input, database: target.database } });
      } else if (target.engine === "sql_server") {
        result = await invoke("execute_sql_server_file", { id: target.id, requestId: token, progress: updates, input: { ...input, encoding: encoding === "auto" ? null : encoding } });
      } else {
        result = await invoke("execute_sqlite_sql_file", { token, progress: updates, input: { ...input, profile: target.profile } });
      }
      setReport(result);
      if (result.transaction === "committed" || (direct && result.transaction !== "not_started")) onApplied?.();
    } catch (reason) { setError(String(reason)); }
    finally { request.current = null; setBusy(false); setCancelling(false); onBusy?.(false); }
  }

  async function cancel() {
    const job = request.current;
    if (!job || job.cancelRequested || (progress && progress.phase !== "running")) return;
    job.cancelRequested = true;
    setCancelling(true);
    try {
      if (job.token && !await cancelToken(job.token) && request.current === job) { job.cancelRequested = false; setCancelling(false); }
    } catch (reason) {
      if (request.current === job) { job.cancelRequested = false; setError(String(reason)); setCancelling(false); }
    }
  }

  function cancelToken(token: string) {
    if (mysql) return invoke<boolean>("cancel_mysql_sql", { id: mysql.id, requestId: token });
    if (sqlServer) return invoke<boolean>("cancel_sql_server_query", { id: sqlServer.id, requestId: token });
    return postgres ? invoke<boolean>("cancel_postgres_sql", { id: postgres.id, request: token }) : invoke<boolean>("cancel_query", { token });
  }

  function reviewRetry() {
    setReport(null); setProgress(null); setError(""); setConfirmed(false); setConfirmation("");
  }

  return <Dialog title={`${engine} SQL 파일 실행`} busy={locked} onClose={onClose}>
    <form onSubmit={run}>
      <p className="confirm-copy"><strong>{name} · {environment}</strong><br />{destination}</p>
      {!report ? <>
        <div className="field"><label htmlFor={pathId}>실행할 SQL 파일</label><span className="file-input">
          <input id={pathId} autoFocus required disabled={locked} value={path} placeholder={sqlServer ? ".sql 파일의 절대 경로" : "UTF-8 .sql 파일의 절대 경로"}
            onChange={event => changePath(event.target.value)} />
          <button type="button" className="secondary" disabled={locked} onClick={() => void choosePath()}>파일 선택</button>
        </span></div>
        {sqlServer && <label className="field">파일 인코딩<select disabled={locked} value={encoding}
          onChange={event => { setEncoding(event.target.value as FileEncoding | "auto"); setConfirmed(false); }}>
          <option value="auto">자동 감지 · BOM 또는 UTF-8</option>
          {Object.entries(fileEncodings).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </select></label>}
        <p className="form-note">{sqlServer
          ? "GO로 구분한 배치를 순서대로 실행합니다. USE 문은 데이터베이스를 전환할 수 있습니다. 오류나 중단 전에 커밋된 변경은 남을 수 있습니다."
          : mysql
          ? "파일을 순서대로 실행합니다. USE 문은 데이터베이스를 전환할 수 있습니다. 오류나 중단 전에 커밋된 변경은 남을 수 있습니다."
          : `파일을 디스크에서 읽어 한 트랜잭션으로 실행합니다. ${postgres
            ? "PostgreSQL 덤프의 텍스트 COPY 데이터도 읽습니다. 재실행 전에는 시퀀스 값처럼 롤백의 영향을 받지 않는 값도 확인하세요."
            : "선택한 SQLite 파일에 스키마와 데이터 변경을 적용합니다."}`}</p>
        {postgres && <DatabasePasswordField credentials={credentials} disabled={locked || Boolean(unavailable)} />}
        {production && <label className="field">운영 확인 문구 PROD<input required autoComplete="off" disabled={locked}
          value={confirmation} onChange={event => setConfirmation(event.target.value)} /></label>}
        <label className="files-check"><input type="checkbox" required checked={confirmed} disabled={locked}
          onChange={event => setConfirmed(event.target.checked)} /> 대상 데이터베이스와 신뢰할 수 있는 SQL 파일을 확인했습니다.</label>
      </> : <>
        <p role={report.status === "failed" ? "alert" : "status"}><strong>{labels[report.status]}</strong> · {count(report.statements, unit)}</p>
        <p className="form-note">{direct && report.transaction === "unknown"
          ? "열린 트랜잭션의 롤백을 확인하지 못했습니다. 서버에 반영된 변경을 확인하세요."
          : direct && report.transaction === "rolled_back" ? finished.cleanup_confirmed
            : target.engine === "sqlite" ? finished[report.transaction].replace(/^서버에서/, "SQLite에서") : finished[report.transaction]}</p>
        {(report.server_interrupted || report.attention === "confirmed") && <p className="form-note">서버가 실행 중단을 확인했습니다.</p>}
        {report.attention === "unconfirmed" && <p className="form-note">서버의 중단 응답을 확인하지 못했습니다.</p>}
        {report.error && <p className="form-error">{report.error.procedure && `${report.error.procedure} · `}
          {report.error.line !== null && `${report.error.line}행 · `}
          {report.error.sql_state ? `SQLSTATE ${report.error.sql_state} · ` : report.error.code ? `오류 ${report.error.code} · ` : ""}{report.error.message}</p>}
        {report.audit_warning && <p className="form-note" role="status">실행 결과를 작업 기록에 남기지 못했습니다.</p>}
      </>}
      {busy && <>
        <progress aria-label="SQL 파일 읽기 진행률" max={100} value={progress ? percentage : undefined} />
        <p className="form-note" role="status">{progress?.phase === "committing" ? "COMMIT 확인 중…"
          : progress?.phase === "rolling_back" ? "ROLLBACK 확인 중…" : cancelling ? "실행 중단 요청 중…"
          : progress ? `${percentage}% 읽음 · ${count(progress.statements, unit)} · ${progress.line}행` : "SQL 파일 실행을 준비하는 중…"}</p>
      </>}
      {(error || unavailable) && <p className="form-error" role="alert">{error || unavailable}</p>}
      <div className="dialog-actions">
        {running && <OperationsButton />}
        <button type="button" className="secondary" disabled={picking || cancelling || (busy && !!progress && progress.phase !== "running")}
          onClick={busy ? () => void cancel() : onClose}>{busy ? "실행 중단" : "닫기"}</button>
        {report ? retryable && <button type="button" className="primary" disabled={Boolean(unavailable)} onClick={reviewRetry}>다시 실행 검토</button>
          : <button type="submit" className="primary" disabled={!canRun}>파일 실행</button>}
      </div>
    </form>
  </Dialog>;
}
