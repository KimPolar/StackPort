import { useId, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Braces, Play, Square } from "lucide-react";
import { CodeTextarea } from "./CodeTextarea";
import { DatabasePreviewGrid, DatabaseStatistics, type DatabasePreviewValue } from "./DatabasePreviewGrid";
import { useGridFind } from "./GridFindBar";
import { Dialog } from "./Dialog";
import { SqlServerParameterFields, type SqlParameter, type SqlServerParameterValue } from "./SqlParameterFields";
import type { ParameterPlan } from "./SqlParameterSets";
import { sqlDocumentEditorId, sqlTabTextLimit, useSqlTabBusy, type SqlTabEditor } from "./SqlTabs";
import { useNetworkQueryActivity } from "./networkQueryActivity";
import { SqlRiskDialog, useSqlExecutionCheck } from "./SqlRiskReview";
import { sqlHistorySource, sqlHistoryStatus, sumHistoryCounts, type SqlHistorySubmission } from "./sqlHistory";

type Scope = "document" | "batch" | "selection";
type QueryInput = {
  sql: string;
  first_line: number;
  cursor_line: number | null;
  confirmation?: string;
  parameters?: (SqlServerParameterValue & { index: number })[];
};
type ResultSet = {
  columns: { name: string; data_type: string }[];
  rows: (DatabasePreviewValue | null)[][];
  rows_received: number;
  more_columns: boolean;
};
type Outcome = {
  status: "succeeded" | "failed" | "cancelled" | "timed_out";
  result_sets: ResultSet[];
  more_sets: boolean;
  completed_batches: number;
  elapsed_ms: number;
  error: { message: string; code: number | null; line: number | null; procedure: string | null } | null;
  attention: "not_sent" | "confirmed" | "unconfirmed" | null;
  transaction: "not_started" | "none_open" | "rolled_back" | "unknown";
  audit_warning: boolean;
};

const statusText = { succeeded: "실행 완료", failed: "실행 실패", cancelled: "실행 중단", timed_out: "시간 초과" };
const transactionText = {
  not_started: "실행 연결에서 시작한 트랜잭션이 없습니다.",
  none_open: "열린 트랜잭션 없이 실행 연결을 닫았습니다.",
  rolled_back: "열린 트랜잭션을 롤백했습니다.",
  unknown: "실행 연결을 닫았습니다. 열린 트랜잭션의 롤백 완료는 확인되지 않았습니다.",
};
const attentionText = {
  not_sent: "중단 시점에 서버 응답을 기다리는 배치가 없었습니다.",
  confirmed: "서버가 중단 요청을 확인했습니다.",
  unconfirmed: "서버의 중단 응답을 확인하지 못했습니다.",
};
const number = new Intl.NumberFormat("ko-KR");
export function SqlServerSqlWorkspace({ id, projectId, database, connection, environment, tab, onRunFile }: {
  id: string; projectId: string; database: string; connection: string; environment: string; tab: SqlTabEditor; onRunFile: () => void;
}) {
  const { text, onTextChange } = tab;
  const [hasSelection, setHasSelection] = useState(false);
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const [resultIndex, setResultIndex] = useState(0);
  const [busy, setBusy] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [preparing, setPreparing] = useState(false);
  const [parameterRequest, setParameterRequest] = useState<{ input: QueryInput; history: SqlHistorySubmission; parameters: SqlParameter[]; parameterScope: string } | null>(null);
  const [error, setError] = useState("");
  const gridFind = useGridFind();
  const editor = useRef<HTMLTextAreaElement>(null);
  const active = useRef<string | null>(null);
  const editorId = sqlDocumentEditorId(tab.tabId);
  const noteId = useId();
  const review = useSqlExecutionCheck(environment);
  const blocked = busy || preparing || review.checking || Boolean(review.proposal || parameterRequest);
  const ready = !blocked && Boolean(text.trim());
  const result = outcome?.result_sets[resultIndex];
  useSqlTabBusy(tab, blocked);
  useNetworkQueryActivity(busy, stopping);

  function queryInput(scope: Scope): QueryInput | null {
    const field = editor.current;
    if (!field || !field.value.trim()) return null;
    const { value, selectionStart, selectionEnd, selectionDirection } = field;
    const selected = scope === "selection";
    const sql = selected ? value.slice(selectionStart, selectionEnd) : value;
    if (!sql.trim()) return null;
    const line = (offset: number) => value.slice(0, offset).split("\n").length;
    return {
      sql,
      first_line: selected ? line(selectionStart) : 1,
      cursor_line: scope === "batch" ? line(selectionDirection === "backward" ? selectionStart : selectionEnd) : null,
    };
  }

  function run(scope: Scope, withParameters = false) {
    if (blocked || active.current) return;
    const input = queryInput(scope);
    if (!input) return;
    setError("");
    const label = { document: "전체 문서", batch: "현재 배치", selection: "선택 영역" }[scope];
    void review.check("sql_server_query_review", { input }, label, (confirmation, checked) => {
      const approved = { ...input, confirmation };
      const history = { scope, sql: scope === "batch" ? sqlHistorySource(input.sql, checked.source_range) : input.sql };
      if (withParameters) void prepareParameters(approved, history);
      else void execute(approved, history);
    }, setError);
  }

  async function prepareParameters(input: QueryInput, history: SqlHistorySubmission) {
    if (active.current || parameterRequest) return;
    active.current = crypto.randomUUID();
    setPreparing(true); setError("");
    try {
      const plan = await invoke<ParameterPlan<number[]>>("sql_server_query_parameters", { input, withScope: true });
      setParameterRequest({ input, history, parameterScope: plan.parameter_scope, parameters: plan.parameters.map(index => ({ index, name: `@P${index}` })) });
    } catch (cause) {
      setError(String(cause));
    } finally {
      active.current = null;
      setPreparing(false);
    }
  }

  async function execute(input: QueryInput, history: SqlHistorySubmission) {
    if (active.current) return;
    const requestId = crypto.randomUUID();
    active.current = requestId;
    setBusy(true); setStopping(false); setError(""); setOutcome(null); setResultIndex(0);
    const finish = tab.startHistory(history.scope, history.sql);
    try {
      const result = await invoke<Outcome>("run_sql_server_query", { id, requestId, input });
      finish({ status: sqlHistoryStatus(result.status), elapsedMs: result.elapsed_ms, database,
        transaction: result.transaction, errorLine: result.error?.line,
        interrupted: result.attention === "confirmed" ? true : result.attention === "unconfirmed" ? false : null,
        displayedRows: sumHistoryCounts(result.result_sets.map(set => set.rows.length)) });
      setOutcome(result);
    } catch (cause) {
      finish({ status: "error", database });
      setError(String(cause));
    } finally {
      active.current = null;
      setBusy(false); setStopping(false);
    }
  }

  async function stop() {
    const requestId = active.current;
    if (!requestId || stopping) return;
    setStopping(true); setError("");
    try {
      const accepted = await invoke<boolean>("cancel_sql_server_query", { id, requestId });
      if (!accepted && active.current === requestId) {
        setStopping(false);
        setError("중단할 실행을 찾을 수 없습니다. 실행 중이라면 다시 시도하세요.");
      }
    } catch (cause) {
      if (active.current === requestId) {
        setStopping(false);
        setError(String(cause));
      }
    }
  }

  return <section className="results-card mysql-sql relational-query-editor" aria-label="SQL Server SQL 편집기">
    <div className="panel-heading"><h2>SQL 편집기</h2><span>{database}</span></div>
    <div className="mysql-sql-actions" role="group" aria-label="SQL 실행">
      <button type="button" className="primary small" disabled={!ready} onClick={() => void run("document")}>
        <Play size={14} aria-hidden /> 전체 실행
      </button>
      <button type="button" className="secondary small" disabled={!ready} onClick={() => void run("batch")}>현재 배치 실행</button>
      <button type="button" className="secondary small" disabled={!ready || !hasSelection} onClick={() => void run("selection")}>선택 실행</button>
      <button type="button" className="secondary small" disabled={!ready} title="현재 배치 또는 선택 영역의 @P1~@P64에 값 입력"
        onClick={() => run(hasSelection ? "selection" : "batch", true)}><Braces size={14} aria-hidden /> 매개변수 실행</button>
      <button type="button" className="secondary small" aria-haspopup="dialog" disabled={blocked} onClick={onRunFile}>SQL 파일 실행</button>
      {busy && <button type="button" className="secondary small" disabled={stopping} onClick={() => void stop()}>
        <Square size={14} aria-hidden /> 실행 중단
      </button>}
      <span role="status">{stopping ? "중단 요청 중…" : busy ? "실행 중…" : review.checking ? "실행 범위 검토 중…" : preparing ? "매개변수 확인 중…" : ""}</span>
    </div>
    <CodeTextarea id={editorId} editorRef={editor} value={text} language="tsql" maxLength={sqlTabTextLimit} readOnly={blocked}
      aria-label="SQL Server SQL 문장" aria-describedby={noteId} placeholder="SELECT …"
      onChange={event => onTextChange(event.target.value)}
      onSelect={event => setHasSelection(event.currentTarget.selectionStart !== event.currentTarget.selectionEnd)}
      onKeyDown={event => {
        if (!(event.ctrlKey || event.metaKey) || event.key !== "Enter" || event.nativeEvent.isComposing) return;
        event.preventDefault();
        const { selectionStart, selectionEnd } = event.currentTarget;
        void run(selectionStart === selectionEnd ? "batch" : "selection");
      }}
      footer={<span>Ctrl + Enter · 현재 배치 또는 선택 실행</span>} />
    <p className="form-note mysql-table-note" id={noteId}>로그인 계정의 권한으로 실행합니다. 커밋된 변경은 유지되고 열린 트랜잭션은 실행 연결이 닫힐 때 롤백됩니다.</p>
    {review.proposal && <SqlRiskDialog target={{ connection, database, environment, scope: review.proposal.scope }}
      review={review.proposal.review} onClose={review.close} onConfirm={review.confirm} />}
    {parameterRequest && <Dialog title="SQL Server 매개변수" busy={false} onClose={() => setParameterRequest(null)}>
      <SqlServerParameterFields parameters={parameterRequest.parameters}
        setScope={{ project_id: projectId, engine: "sql_server", key: parameterRequest.parameterScope }}
        dismiss={() => setParameterRequest(null)} submit={values => {
        setParameterRequest(null);
        void execute({ ...parameterRequest.input, parameters: parameterRequest.parameters.map(({ index }, position) => ({ index, ...values[position] })) },
          parameterRequest.history);
      }} />
    </Dialog>}
    {error && <p className="error-banner" role="alert">{error}</p>}
    {outcome && <section aria-label="SQL Server 실행 결과">
      <div className="panel-heading mysql-catalog-heading"><h3>실행 결과</h3>
        <div className="sql-editor-actions">
          <span className="result-count">{number.format(outcome.elapsed_ms)} ms</span>
          {result && <DatabaseStatistics find={gridFind} engine="sql_server" data={result} />}
        </div>
      </div>
      <p className="form-note mysql-table-note" role="status">{statusText[outcome.status]} · 완료한 배치 {number.format(outcome.completed_batches)}개
        {outcome.attention && <> · {attentionText[outcome.attention]}</>} {transactionText[outcome.transaction]}</p>
      {outcome.error && <p className="error-banner" role="alert">
        {outcome.error.code !== null && <>오류 {outcome.error.code} · </>}
        {outcome.error.procedure && <>{outcome.error.procedure} · </>}
        {outcome.error.line !== null && <>{outcome.error.line}행 · </>}{outcome.error.message}
      </p>}
      {outcome.audit_warning && <p className="form-note mysql-table-note">SQL 실행을 감사 로그에 저장하지 못했습니다.</p>}
      {outcome.more_sets && <p className="form-note mysql-table-note">앞 {outcome.result_sets.length}개 결과 집합을 표시합니다.</p>}
      {outcome.result_sets.length > 1 && <div className="mysql-sql-actions">
        <label className="field">결과 집합<select value={resultIndex} onChange={event => setResultIndex(Number(event.target.value))}>
          {outcome.result_sets.map((_, index) => <option key={index} value={index}>결과 {index + 1}</option>)}
        </select></label>
      </div>}
      {result && <>
        <p className="form-note mysql-table-note">{number.format(result.rows_received)}행 수신
          {result.rows.length < result.rows_received && <> · 앞 {number.format(result.rows.length)}행 표시</>}
          {result.more_columns && <> · 앞 {result.columns.length}개 열 표시</>}</p>
        <DatabasePreviewGrid find={gridFind} columns={result.columns} rows={result.rows} label="SQL Server SQL 결과 표" />
      </>}
    </section>}
  </section>;
}
