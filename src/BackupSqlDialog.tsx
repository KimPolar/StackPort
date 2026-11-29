import { useId, useRef, useState, type FormEvent } from "react";
import { Channel, invoke } from "@tauri-apps/api/core";
import { Dialog } from "./Dialog";
import { displayFilePath } from "./fileBrowse";

type Contents = "all" | "schema" | "data";
export type BackupSqlEngine = "postgres" | "sqlite";
type BackupSource = { id: string; path: string; engine: BackupSqlEngine };
type ConversionProgress = { phase: "checking" | "hashing" | "saving" }
  | { phase: "converting"; bytes_written: string };
type ConversionReport = { path: string; size_bytes: string; source_sha256: string; sha256: string; tool_version: string; audit_warning: boolean };

const bytes = new Intl.NumberFormat("ko-KR");

export function BackupSqlDialog({ run, onBusy, onClose }: {
  run?: BackupSource;
  onBusy: (busy: boolean) => void;
  onClose: () => void;
}) {
  const sourceId = useId();
  const destinationId = useId();
  const contentsId = useId();
  const engineId = useId();
  const [selectedEngine, setSelectedEngine] = useState<BackupSqlEngine>("postgres");
  const [source, setSource] = useState("");
  const [destination, setDestination] = useState("");
  const [contents, setContents] = useState<Contents>("all");
  const [picker, setPicker] = useState(false);
  const [progress, setProgress] = useState<ConversionProgress | null>(null);
  const [report, setReport] = useState<ConversionReport | null>(null);
  const [cancelling, setCancelling] = useState(false);
  const [error, setError] = useState("");
  const request = useRef<string | null>(null);
  const busy = picker || progress !== null;
  const engine = run?.engine ?? selectedEngine;
  const postgres = engine === "postgres";

  async function choose(kind: "source" | "destination") {
    if (busy) return;
    setPicker(true);
    setError("");
    try {
      const command = kind === "source" ? postgres ? "choose_postgres_restore_archive" : "choose_sqlite_file" : "choose_backup_sql_destination";
      const path = await invoke<string | null>(command);
      if (path) (kind === "source" ? setSource : setDestination)(path);
    } catch (reason) { setError(String(reason)); }
    finally { setPicker(false); }
  }

  async function convert(event: FormEvent) {
    event.preventDefault();
    if (busy || request.current || report || !destination.trim() || (!run && !source.trim())) return;
    const token = crypto.randomUUID();
    const updates = new Channel<ConversionProgress>();
    updates.onmessage = update => { if (request.current === token) setProgress(update); };
    request.current = token;
    setError("");
    setProgress({ phase: "checking" });
    onBusy(true);
    try {
      setReport(await invoke<ConversionReport>(postgres ? "convert_postgres_backup_sql" : "convert_sqlite_backup_sql", {
        request: token, progress: updates,
        input: { source: run ? { kind: "run", id: run.id } : { kind: "file", path: source.trim() }, contents, destination: destination.trim() },
      }));
    } catch (reason) { setError(String(reason)); }
    finally { request.current = null; setProgress(null); setCancelling(false); onBusy(false); }
  }

  async function cancel() {
    const token = request.current;
    if (!token || cancelling || progress?.phase === "saving") return;
    setCancelling(true);
    try {
      if (!await invoke<boolean>("cancel_backup_sql", { request: token })) setCancelling(false);
    } catch (reason) { setError(String(reason)); setCancelling(false); }
  }

  return <Dialog title={`${postgres ? "PostgreSQL" : "SQLite"} 백업 SQL 변환`} onClose={onClose} busy={busy} className="backup-archive-sql">
    <form onSubmit={convert}>
      {report ? <>
        <p role="status"><strong>SQL 파일을 저장했습니다.</strong></p>
        <dl className="backup-history-detail">
          <dt>파일 경로</dt><dd>{displayFilePath(report.path)}</dd>
          <dt>파일 크기</dt><dd>{bytes.format(BigInt(report.size_bytes))} B</dd>
          <dt>도구</dt><dd>{postgres ? "pg_restore" : "SQLite"} {report.tool_version}</dd>
          <dt>원본 SHA-256</dt><dd><code>{report.source_sha256}</code></dd>
          <dt>SQL 파일 SHA-256</dt><dd><code>{report.sha256}</code></dd>
        </dl>
        {report.audit_warning && <p className="form-note" role="status">변환 결과를 작업 기록에 남기지 못했습니다.</p>}
      </> : <>
        {!run && <div className="field"><label htmlFor={engineId}>백업 파일 종류</label>
          <select id={engineId} disabled={busy} value={engine} onChange={event => {
            setSelectedEngine(event.target.value as BackupSqlEngine); setSource(""); setError("");
          }}>
            <option value="postgres">PostgreSQL 커스텀 아카이브</option>
            <option value="sqlite">SQLite 독립 백업</option>
          </select>
        </div>}
        <div className="field"><label htmlFor={sourceId}>백업 파일 경로</label><span className="file-input">
          <input id={sourceId} autoFocus={!run} required readOnly={Boolean(run)} disabled={busy} value={run ? displayFilePath(run.path) : source}
            onChange={event => setSource(event.target.value)} placeholder={postgres ? "절대 경로 (.backup 또는 .dump)" : "SQLite 백업 파일의 절대 경로"} />
          {!run && <button type="button" className="secondary" disabled={busy} onClick={() => void choose("source")}>백업 파일 선택</button>}
        </span></div>
        <div className="field"><label htmlFor={destinationId}>SQL 파일 경로</label><span className="file-input">
          <input id={destinationId} autoFocus={Boolean(run)} required disabled={busy} value={destination}
            onChange={event => setDestination(event.target.value)} placeholder="새 .sql 파일의 절대 경로" />
          <button type="button" className="secondary" disabled={busy} onClick={() => void choose("destination")}>저장 위치 선택</button>
        </span></div>
        <div className="field"><label htmlFor={contentsId}>변환할 내용</label>
          <select id={contentsId} disabled={busy} value={contents} onChange={event => setContents(event.target.value as Contents)}>
            <option value="all">구조와 데이터</option><option value="schema">구조만</option><option value="data">데이터만</option>
          </select>
        </div>
        <p className="form-note">{postgres ? "커스텀 백업을 로컬에서 psql용 스크립트로 변환합니다." : "독립 SQLite 백업의 일반 테이블과 스키마를 로컬에서 SQL로 변환합니다."} {run && "이력에 저장된 원본 지문을 확인합니다. "}스크립트는 신뢰하는 백업에서 생성한 뒤 검토하고 실행하세요.</p>
      </>}
      {error && <p className="form-error" role="alert">{error}</p>}
      {progress && <p className="form-note" role="status">{cancelling ? "변환 취소 중…"
        : progress.phase === "converting" ? `SQL 생성 중… ${bytes.format(BigInt(progress.bytes_written))} B`
        : progress.phase === "checking" ? "백업 파일과 변환 도구 확인 중…"
        : progress.phase === "hashing" ? "SQL 파일 지문 계산 중…" : "SQL 파일 저장 중…"}</p>}
      <div className="dialog-actions">
        <button type="button" className="secondary" disabled={picker || cancelling || progress?.phase === "saving"}
          onClick={progress ? () => void cancel() : onClose}>{progress ? "변환 중단" : "닫기"}</button>
        {!report && <button type="submit" className="primary" disabled={busy || !destination.trim() || (!run && !source.trim())}>SQL 파일 만들기</button>}
      </div>
    </form>
  </Dialog>;
}
