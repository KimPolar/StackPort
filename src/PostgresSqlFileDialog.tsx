import { useId, useRef, useState, type FormEvent } from "react";
import { Channel, invoke } from "@tauri-apps/api/core";
import { DatabasePasswordField, useDatabaseCredentials } from "./DatabasePasswordField";
import { Dialog } from "./Dialog";
import type { PostgresProfile } from "./PostgresWorkspace";

type Progress = { phase: "running" | "committing" | "rolling_back"; bytes_read: string; total_bytes: string; statements: number; line: number };
type Report = { status: "succeeded" | "failed" | "cancelled" | "timed_out"; transaction: "not_started" | "committed" | "rolled_back" | "unknown";
  statements: number; error: { line: number | null; sql_state: string | null; message: string } | null; audit_warning: boolean };
const numbers = new Intl.NumberFormat("ko-KR");
const count = (value: number) => `${numbers.format(value)}개 문장 처리`;
const labels: Record<Report["status"], string> = { succeeded: "SQL 파일 실행 완료", failed: "SQL 파일 실행 실패", cancelled: "SQL 파일 실행 중단", timed_out: "SQL 파일 실행 시간 초과" };
const finished: Record<Report["transaction"], string> = {
  committed: "서버에서 COMMIT을 확인했습니다.",
  rolled_back: "서버에서 ROLLBACK을 확인했습니다. 재실행은 파일 처음부터 시작합니다.",
  not_started: "파일의 SQL 실행을 시작하기 전에 중단됐습니다.",
  unknown: "트랜잭션 결과를 확인하지 못했습니다. 대상 데이터를 확인하세요.",
};

export function PostgresSqlFileDialog({ id, profile, server, unavailable, onBusy, onClose }: {
  id: string; profile: PostgresProfile; server: string; unavailable: string;
  onBusy: (busy: boolean) => void; onClose: () => void;
}) {
  const pathId = useId();
  const [path, setPath] = useState("");
  const [confirmed, setConfirmed] = useState(false);
  const [confirmation, setConfirmation] = useState("");
  const [busy, setBusy] = useState(false);
  const [picking, setPicking] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [progress, setProgress] = useState<Progress | null>(null);
  const [report, setReport] = useState<Report | null>(null);
  const [error, setError] = useState("");
  const request = useRef<string | null>(null);
  const credentials = useDatabaseCredentials("postgres", profile);
  const production = profile.settings.environment === "PROD";
  const locked = busy || picking;
  const canRun = !locked && !unavailable && !credentials.clearing && path.trim() && confirmed && (!production || confirmation === "PROD");
  const retryable = report?.transaction === "not_started" || report?.transaction === "rolled_back";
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
    const token = crypto.randomUUID();
    const updates = new Channel<Progress>();
    updates.onmessage = value => { if (request.current === token) setProgress(value); };
    request.current = token;
    setBusy(true); setError(""); setProgress(null); onBusy(true);
    try {
      const { password, useSavedPassword } = credentials.take();
      setReport(await invoke<Report>("execute_postgres_sql_file", {
        id, request: token, password, useSavedPassword, progress: updates, input: { path: path.trim(), confirmed, confirmation },
      }));
    } catch (reason) { setError(String(reason)); }
    finally { request.current = null; setBusy(false); setCancelling(false); onBusy(false); }
  }

  async function cancel() {
    if (!request.current || cancelling || (progress && progress.phase !== "running")) return;
    setCancelling(true);
    try {
      if (!await invoke<boolean>("cancel_postgres_sql", { id, request: request.current })) setCancelling(false);
    } catch (reason) { setError(String(reason)); setCancelling(false); }
  }

  function reviewRetry() {
    setReport(null); setProgress(null); setError(""); setConfirmed(false); setConfirmation("");
  }

  return <Dialog title="PostgreSQL SQL 파일 실행" busy={locked} onClose={onClose}>
    <form onSubmit={run} aria-busy={busy}>
      <p className="confirm-copy"><strong>{profile.settings.name} · {profile.settings.environment}</strong><br />{server} / {profile.settings.database}</p>
      {!report ? <>
        <div className="field"><label htmlFor={pathId}>실행할 SQL 파일</label><span className="file-input">
          <input id={pathId} autoFocus required disabled={locked} value={path} placeholder="UTF-8 .sql 파일의 절대 경로"
            onChange={event => changePath(event.target.value)} />
          <button type="button" className="secondary" disabled={locked} onClick={() => void choosePath()}>파일 선택</button>
        </span></div>
        <p className="form-note">파일을 디스크에서 읽어 한 트랜잭션으로 실행합니다. PostgreSQL 덤프의 텍스트 COPY 데이터도 읽습니다. 재실행 전에는 시퀀스 값처럼 롤백의 영향을 받지 않는 값도 확인하세요.</p>
        <DatabasePasswordField credentials={credentials} disabled={locked || Boolean(unavailable)} />
        {production && <label className="field">운영 확인 문구 PROD<input required autoComplete="off" disabled={locked}
          value={confirmation} onChange={event => setConfirmation(event.target.value)} /></label>}
        <label className="files-check"><input type="checkbox" required checked={confirmed} disabled={locked}
          onChange={event => setConfirmed(event.target.checked)} /> 대상 데이터베이스와 신뢰할 수 있는 SQL 파일을 확인했습니다.</label>
      </> : <>
        <p role={report.status === "failed" ? "alert" : "status"}><strong>{labels[report.status]}</strong> · {count(report.statements)}</p>
        <p className="form-note">{finished[report.transaction]}</p>
        {report.error && <p className="form-error">{report.error.line !== null && `${report.error.line}행 · `}
          {report.error.sql_state && `SQLSTATE ${report.error.sql_state} · `}{report.error.message}</p>}
        {report.audit_warning && <p className="form-note" role="status">실행 결과를 작업 기록에 남기지 못했습니다.</p>}
      </>}
      {busy && <>
        <progress aria-label="SQL 파일 읽기 진행률" max={100} value={progress ? percentage : undefined} />
        <p className="form-note" role="status">{progress?.phase === "committing" ? "서버의 COMMIT 확인 중…"
          : progress?.phase === "rolling_back" ? "서버의 ROLLBACK 확인 중…" : cancelling ? "실행 중단 요청 중…"
          : progress ? `${percentage}% 읽음 · ${count(progress.statements)} · ${progress.line}행` : "실행용 PostgreSQL 연결을 준비하는 중…"}</p>
      </>}
      {(error || unavailable) && <p className="form-error" role="alert">{error || unavailable}</p>}
      <div className="dialog-actions">
        <button type="button" className="secondary" disabled={picking || cancelling || (busy && !!progress && progress.phase !== "running")}
          onClick={busy ? () => void cancel() : onClose}>{busy ? "실행 중단" : "닫기"}</button>
        {report ? retryable && <button type="button" className="primary" disabled={Boolean(unavailable)} onClick={reviewRetry}>다시 실행 검토</button>
          : <button type="submit" className="primary" disabled={!canRun}>파일 실행</button>}
      </div>
    </form>
  </Dialog>;
}
