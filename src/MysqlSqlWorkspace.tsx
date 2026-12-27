import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Download, Play, Square } from "lucide-react";
import { CodeTextarea } from "./CodeTextarea";
import { Dialog } from "./Dialog";
import { DatabasePreviewGrid, DatabaseStatistics, type DatabasePreviewValue as MysqlValue } from "./DatabasePreviewGrid";
import { useGridFind } from "./GridFindBar";
import { MysqlQueryPlan, type MysqlPlan } from "./MysqlQueryPlan";
import type { MysqlPlanCapabilities } from "./MysqlPlanSupport";
import { MysqlScriptResults, type MysqlScriptOutcome } from "./MysqlScriptResults";
import type { MysqlExportTarget, MysqlSqlBinding } from "./MysqlResultExport";
import { SqlParameterSets, type ParameterInput, type ParameterPlan, type ParameterSetScope } from "./SqlParameterSets";
import { sqlDocumentEditorId, sqlTabTextLimit, useSqlTabBusy, type SqlTabEditor } from "./SqlTabs";
import { useNetworkQueryActivity } from "./networkQueryActivity";
import { needsSqlReview, SqlRiskSummary, type SqlExecutionReview } from "./SqlRiskReview";
import { sqlHistorySource, sqlHistoryStatus, sumHistoryCounts } from "./sqlHistory";

type ParameterKind = "text" | "integer" | "real" | "null";
type Parameter = ParameterInput<ParameterKind>;
type Action = "execute" | "estimate" | "analyze" | "script";
type ScriptScope = { kind: "document" } | { kind: "current"; cursor_byte: number }
  | { kind: "selection"; start_byte: number; end_byte: number };
type Statement = { sql: string; database: string | null; scope: "문장" | "선택 영역" | "전체 문서" | "현재 문장"; parameterScope?: string; historySql?: string;
  script?: { scope: ScriptScope; autocommit: boolean; confirmation: string } };
type Result = { columns: { name: string; data_type: string }[]; rows: (MysqlValue | null)[][];
  more_rows: boolean; more_columns: boolean; elapsed_ms: number };

const number = new Intl.NumberFormat("ko-KR");
const encoder = new TextEncoder();

export function MysqlSqlWorkspace({ id, projectId, database, capabilities, connection, environment, tab, onExport, onRunFile }: {
  id: string;
  projectId: string;
  database: string | null;
  capabilities: MysqlPlanCapabilities;
  connection: string;
  environment: string;
  tab: SqlTabEditor;
  onExport: (source: MysqlExportTarget) => void;
  onRunFile: () => void;
}) {
  const [hasSelection, setHasSelection] = useState(false);
  const [busy, setBusy] = useState(false);
  const [running, setRunning] = useState<string | null>(null);
  const [cancelPending, setCancelPending] = useState(false);
  const [draft, setDraft] = useState<{ statement: Statement; parameters: Parameter[]; action: Action | "export" } | null>(null);
  const [readyKey, setReadyKey] = useState<string | null>(null);
  const [result, setResult] = useState<{ data: Result; statement: Statement; parameterFields: Pick<Parameter, "kind" | "masked">[] } | null>(null);
  const [plan, setPlan] = useState<MysqlPlan | null>(null);
  const [view, setView] = useState<"data" | "plan">("data");
  const [analysisTarget, setAnalysisTarget] = useState<Statement | null>(null);
  const [scriptMode, setScriptMode] = useState(false);
  const [autocommit, setAutocommit] = useState(true);
  const [scriptConfirmation, setScriptConfirmation] = useState<{ statement: Statement; review: SqlExecutionReview; text: string } | null>(null);
  const [scriptResult, setScriptResult] = useState<MysqlScriptOutcome | null>(null);
  const [error, setError] = useState("");
  const gridFind = useGridFind();
  const mounted = useRef(false);
  const pending = useRef(false);
  const active = useRef<string | null>(null);
  const editor = useRef<HTMLTextAreaElement>(null);
  const { text, onTextChange } = tab;
  useSqlTabBusy(tab, busy || !!draft || !!analysisTarget || !!scriptConfirmation);
  useNetworkQueryActivity(running !== null, cancelPending);
  const setScope: ParameterSetScope | undefined = draft?.statement.parameterScope
    ? { project_id: projectId, engine: draft.statement.script ? "mysql_script" : "mysql", key: draft.statement.parameterScope }
    : undefined;
  const cannotSubmit = Boolean(setScope && readyKey !== setScope.key) || Boolean(draft?.parameters.some(parameter => parameter.needsValue));
  const supportHint = useId();
  const unavailable = [!capabilities.estimate && "실행 계획", !capabilities.analyze && "실행 분석"].filter(Boolean).join(" 및 ");

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      if (active.current) void invoke("cancel_mysql_sql", { id, requestId: active.current }).catch(() => {});
    };
  }, [id]);

  function prepare(selected: boolean, action: Action = "execute") {
    if (pending.current || draft || analysisTarget) return;
    if ((action === "estimate" || action === "analyze") && !capabilities[action]) return;
    const field = editor.current;
    const selection = selected && field && field.selectionStart !== field.selectionEnd
      ? text.slice(field.selectionStart, field.selectionEnd) : null;
    if (selected && action === "execute" && selection === null) return;
    const sql = selection ?? text;
    if (!sql.trim()) return;
    const statement: Statement = { sql, database, scope: selection === null ? "문장" : "선택 영역" };
    if (action === "analyze") setAnalysisTarget(statement);
    else void prepareRequest(statement, action);
  }

  async function prepareScript(kind: ScriptScope["kind"]) {
    const field = editor.current;
    if (!field || pending.current || draft || scriptConfirmation || !field.value.trim()) return;
    const { value, selectionStart, selectionEnd, selectionDirection } = field;
    const position = (chars: number) => encoder.encode(value.slice(0, chars)).length;
    let scope: ScriptScope = { kind: "document" };
    if (kind === "selection") {
      if (selectionStart === selectionEnd) return;
      scope = { kind, start_byte: position(selectionStart), end_byte: position(selectionEnd) };
    } else if (kind === "current") {
      scope = { kind, cursor_byte: position(selectionDirection === "backward" ? selectionStart : selectionEnd) };
    }
    const statement: Statement = { sql: value, database, scope: kind === "document" ? "전체 문서" : kind === "current" ? "현재 문장" : "선택 영역",
      script: { scope, autocommit, confirmation: "" } };
    pending.current = true;
    setBusy(true); setError("");
    let review: SqlExecutionReview;
    try {
      review = await invoke<SqlExecutionReview>("mysql_script_review", { id, sql: value, scope });
    } catch (cause) {
      if (mounted.current) setError(String(cause));
      return;
    } finally {
      pending.current = false;
      if (mounted.current) setBusy(false);
    }
    if (!mounted.current) return;
    const source = kind === "current" ? sqlHistorySource(value, review.source_range)
      : kind === "selection" ? value.slice(selectionStart, selectionEnd) : value;
    statement.historySql = review.delimiter && source ? "DELIMITER " + review.delimiter + "\n" + source : source;
    if (environment === "PROD" || needsSqlReview(review, environment)) setScriptConfirmation({ statement, review, text: "" });
    else void prepareRequest(statement, "script");
  }

  async function prepareRequest(statement: Statement, action: Action) {
    if (pending.current) return;
    pending.current = true; setBusy(true); setError("");
    try {
      const args = { id, sql: statement.sql, withScope: true };
      const plan = statement.script
        ? await invoke<ParameterPlan<number>>("mysql_script_parameters", { ...args, scope: statement.script.scope })
        : await invoke<ParameterPlan<number>>("mysql_sql_parameters", { ...args, selectOnly: action !== "execute" });
      if (!mounted.current) return;
      if (plan.parameters) {
        setReadyKey(null);
        setDraft({ statement: { ...statement, parameterScope: plan.parameter_scope }, action,
          parameters: Array.from({ length: plan.parameters }, () => ({ kind: "text", value: "", masked: false })) });
      } else await execute(statement, [], action);
    } catch (cause) { if (mounted.current) setError(String(cause)); }
    finally { pending.current = false; if (mounted.current) setBusy(false); }
  }

  async function execute(statement: Statement, values: Parameter[], action: Action) {
    const requestId = crypto.randomUUID();
    active.current = requestId; setRunning(requestId);
    const args = { id, requestId, database: statement.database, sql: statement.sql, parameters: bindings(values) };
    const scope = statement.scope === "현재 문장" ? "statement" : statement.scope === "선택 영역" ? "selection" : "document";
    const finish = tab.startHistory(scope, statement.script ? statement.historySql : statement.sql);
    try {
      if (action === "script" && statement.script) {
        setScriptResult(null);
        const outcome = await invoke<MysqlScriptOutcome>("run_mysql_script", { id, requestId, input: {
          ...statement.script, sql: statement.sql, database: statement.database, parameters: args.parameters,
        } });
        const sets = outcome.statements.flatMap(item => item.sets);
        finish({ status: sqlHistoryStatus(outcome.status), elapsedMs: outcome.elapsed_ms, database: statement.database,
          transaction: outcome.transaction, interrupted: outcome.server_interrupted, errorLine: outcome.error?.line,
          displayedRows: sumHistoryCounts(sets.map(set => set.columns.length ? set.rows.length : undefined)),
          affectedRows: sumHistoryCounts(sets.map(set => set.affected_rows)),
        });
        if (mounted.current) setScriptResult(outcome);
      } else if (action === "execute") {
        const data = await invoke<Result>("run_mysql_sql", args);
        finish({ status: "completed", elapsedMs: data.elapsed_ms, database: statement.database, displayedRows: data.rows.length });
        if (mounted.current) {
          setResult({ data, statement, parameterFields: values.map(({ kind, masked }) => ({ kind, masked })) });
          setView("data");
        }
      } else {
        const data = await invoke<MysqlPlan>("mysql_sql_plan", { ...args, analyzed: action === "analyze" });
        finish({ status: "planned", database: statement.database });
        if (mounted.current) { setPlan(data); setView("plan"); }
      }
    } catch (cause) {
      const message = String(cause);
      const status = message.startsWith("MySQL 요청을 중단했습니다.") || message.startsWith("MySQL 오류 1317 ")
        ? "cancelled" : message.startsWith("MySQL 조회 시간이 초과되었습니다.") || message.startsWith("MySQL 오류 3024 ")
          ? "timed_out" : "error";
      finish({ status, database: statement.database });
      if (mounted.current) setError(message);
    }
    finally {
      active.current = null;
      if (mounted.current) { setRunning(null); setCancelPending(false); }
    }
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!draft || pending.current || cannotSubmit) return;
    if (draft.action === "export") {
      exportResult(draft.statement, bindings(draft.parameters));
      setDraft(null);
      return;
    }
    pending.current = true; setBusy(true); setError(""); setDraft(null);
    try { await execute(draft.statement, draft.parameters, draft.action); }
    finally { pending.current = false; if (mounted.current) setBusy(false); }
  }

  function exportResult(statement: Statement, parameters: MysqlSqlBinding[]) {
    onExport({ kind: "sql", database: statement.database, sql: statement.sql, parameters });
  }

  async function cancel(requestId: string) {
    setCancelPending(true);
    try {
      const sent = await invoke<boolean>("cancel_mysql_sql", { id, requestId });
      if (!sent && mounted.current && active.current === requestId) setCancelPending(false);
    } catch (cause) {
      if (mounted.current && active.current === requestId) { setCancelPending(false); setError(String(cause)); }
    }
  }

  function updateParameter(index: number, change: Partial<Parameter>) {
    setDraft(current => current && { ...current, parameters: current.parameters.map((parameter, i) => i === index ? { ...parameter, ...change } : parameter) });
  }

  return <section className="results-card mysql-sql" aria-label="MySQL SQL 편집기">
    <div className="panel-heading"><h2>SQL 편집기</h2><span>{database ?? "기본 DB 선택 안 됨"}</span></div>
    <div className="mysql-sql-actions" role="group" aria-label="MySQL 실행 방식">
      <button type="button" className="secondary small" disabled={busy || !!draft} aria-pressed={!scriptMode}
        onClick={() => { setScriptMode(false); setError(""); }}>읽기 전용 조회</button>
      <button type="button" className="secondary small" disabled={busy || !!draft} aria-pressed={scriptMode}
        onClick={() => { setScriptMode(true); setError(""); }}>SQL 스크립트</button>
    </div>
    <div className="mysql-sql-actions">
      {scriptMode ? <>
        <button type="button" className="primary small" disabled={busy || !!draft || !text.trim()} onClick={() => prepareScript("document")}>
          <Play size={14} aria-hidden /> 전체 실행</button>
        <button type="button" className="secondary small" disabled={busy || !!draft || !text.trim()} onClick={() => prepareScript("current")}>현재 문장 실행</button>
        <button type="button" className="secondary small" disabled={busy || !!draft || !hasSelection} onClick={() => prepareScript("selection")}>선택 실행</button>
        <label className="mysql-mask"><input type="checkbox" checked={autocommit} disabled={busy || !!draft}
          onChange={event => setAutocommit(event.target.checked)} /> 자동 커밋</label>
      </> : <>
      <button type="button" className="primary small" disabled={busy || !!draft || !text.trim()} onClick={() => void prepare(false)}>
        <Play size={14} aria-hidden /> 문장 실행</button>
      <button type="button" className="secondary small" disabled={busy || !!draft || !hasSelection} onClick={() => void prepare(true)}>선택 실행</button>
      <button type="button" className="secondary small" disabled={!capabilities.estimate || busy || !!draft || !text.trim()}
        aria-describedby={!capabilities.estimate ? supportHint : undefined} onClick={() => prepare(true, "estimate")}>실행 계획</button>
      <button type="button" className="secondary small" disabled={!capabilities.analyze || busy || !!draft || !text.trim()}
        aria-describedby={!capabilities.analyze ? supportHint : undefined} onClick={() => prepare(true, "analyze")}>실행 분석</button>
      </>}
      <button type="button" className="secondary small" aria-haspopup="dialog" disabled={busy || !!draft} onClick={onRunFile}>SQL 파일 실행</button>
      {running && <button type="button" className="secondary small" disabled={cancelPending} onClick={() => void cancel(running)}>
        <Square size={14} aria-hidden /> 실행 중단</button>}
      {busy && <span role="status">{cancelPending ? "중단 요청 중…" : running ? "실행 중…" : "문장 확인 중…"}</span>}
    </div>
    {!scriptMode && unavailable && <p id={supportHint} className="mysql-plan-unavailable">
      이 연결에서는 {unavailable} 지원 여부를 확인할 수 없습니다.
    </p>}
    <CodeTextarea id={sqlDocumentEditorId(tab.tabId)} editorRef={editor} aria-label="MySQL SQL 문장" value={text} language="mysql" maxLength={sqlTabTextLimit}
      readOnly={busy || Boolean(draft)} placeholder="SELECT ..." onChange={event => onTextChange(event.target.value)}
      onSelect={event => setHasSelection(event.currentTarget.selectionStart !== event.currentTarget.selectionEnd)}
      onKeyDown={event => {
        if ((event.ctrlKey || event.metaKey) && event.key === "Enter" && !event.nativeEvent.isComposing) {
          event.preventDefault();
          const selected = event.currentTarget.selectionStart !== event.currentTarget.selectionEnd;
          if (scriptMode) prepareScript(selected ? "selection" : "current");
          else prepare(selected);
        }
      }} footer={<span>{scriptMode ? "Ctrl + Enter · 현재 문장 또는 선택 실행" : "Ctrl + Enter · 한 번에 한 문장"}</span>} />
    {scriptMode && <p className="form-note mysql-table-note">스크립트가 끝나면 열린 트랜잭션을 롤백합니다. 일부 DDL은 자동 커밋 설정과 관계없이 커밋됩니다. 프로시저 본문은 <code>DELIMITER</code>로 구분하세요.</p>}
    {draft && <form className="mysql-sql-parameters" onSubmit={event => void submit(event)}>
      <h3>{draft.action === "export" ? "내보내기 매개변수 다시 입력"
        : draft.action === "estimate" ? "실행 계획 매개변수" : draft.action === "analyze" ? "실행 분석 매개변수" : "SQL 매개변수"}</h3>
      <p className="form-note">{draft.statement.scope} · {draft.statement.database ?? "기본 DB 선택 안 됨"}</p>
      {setScope && <SqlParameterSets scope={setScope} fields={draft.parameters} allowedKinds={["text", "integer", "real", "null"]}
        disabled={busy} onReady={() => setReadyKey(setScope.key)}
        apply={parameters => setDraft(current => current && { ...current, parameters })} />}
      {draft.parameters.map((parameter, index) => <fieldset className="mysql-parameter" key={index}>
        <legend>매개변수 {index + 1}</legend>
        <label className="field">타입<select value={parameter.kind} onChange={event => updateParameter(index, {
          kind: event.target.value as ParameterKind, needsValue: event.target.value !== "null" && parameter.needsValue,
        })}>
          <option value="text">문자열</option><option value="integer">정수</option><option value="real">실수</option><option value="null">NULL</option>
        </select></label>
        {parameter.kind !== "null" && <>
          <label className="field">값<input type={parameter.masked ? "password" : "text"} autoComplete="off" aria-label={`매개변수 ${index + 1} 값`}
            value={parameter.value} maxLength={65536} onChange={event => updateParameter(index, { value: event.target.value, needsValue: false })} /></label>
          <label className="mysql-mask"><input type="checkbox" checked={parameter.masked} onChange={event => updateParameter(index, { masked: event.target.checked })} /> 값 숨기기</label>
        </>}
      </fieldset>)}
      <div className="mysql-sql-actions">
        <button type="button" className="secondary small" onClick={() => setDraft(null)}>취소</button>
        <button type="submit" className="primary small" disabled={cannotSubmit}>{draft.action === "export" ? "파일 설정"
          : draft.action === "estimate" ? "계획 확인" : "바인딩하고 실행"}</button>
      </div>
    </form>}
    {analysisTarget && <Dialog title="MySQL 실행 분석" busy={false} onClose={() => setAnalysisTarget(null)}>
      <form onSubmit={event => {
        event.preventDefault();
        setAnalysisTarget(null);
        void prepareRequest(analysisTarget, "analyze");
      }}>
        <p className="confirm-copy">읽기 전용으로 {analysisTarget.scope}을 실제 실행해 행 수와 시간을 측정합니다.</p>
        <div className="dialog-actions">
          <button type="button" className="secondary" onClick={() => setAnalysisTarget(null)}>취소</button>
          <button type="submit" className="primary">분석 실행</button>
        </div>
      </form>
    </Dialog>}
    {scriptConfirmation && <Dialog title={environment === "PROD" ? "운영 스크립트 실행" : "SQL 실행 검토"}
      busy={false} onClose={() => setScriptConfirmation(null)}>
      <form onSubmit={event => {
        event.preventDefault();
        const { statement, text } = scriptConfirmation;
        if ((environment === "PROD" && text !== "PROD") || !statement.script) return;
        setScriptConfirmation(null);
        void prepareRequest({ ...statement, script: { ...statement.script, confirmation: text } }, "script");
      }}>
        <SqlRiskSummary target={{ connection, environment, database: scriptConfirmation.statement.database, scope: scriptConfirmation.statement.scope }}
          review={scriptConfirmation.review} />
        {environment === "PROD" && <label className="field">운영 환경 확인<input autoFocus value={scriptConfirmation.text} placeholder="PROD" autoComplete="off"
          onChange={event => setScriptConfirmation({ ...scriptConfirmation, text: event.target.value })} /></label>}
        <div className="dialog-actions">
          <button type="button" className="secondary" autoFocus={environment !== "PROD"} onClick={() => setScriptConfirmation(null)}>취소</button>
          <button type="submit" className="primary" disabled={environment === "PROD" && scriptConfirmation.text !== "PROD"}>계속</button>
        </div>
      </form>
    </Dialog>}
    {error && <p className="error-banner" role="alert">{error}</p>}
    {scriptMode && scriptResult && <MysqlScriptResults outcome={scriptResult} />}
    {!scriptMode && result && plan && <div className="mysql-sql-actions" role="group" aria-label="MySQL 결과 보기">
      <button type="button" className="secondary small" aria-pressed={view === "data"} onClick={() => setView("data")}>데이터 결과</button>
      <button type="button" className="secondary small" aria-pressed={view === "plan"} onClick={() => setView("plan")}>계획 결과</button>
    </div>}
    {!scriptMode && view === "plan" && plan && <MysqlQueryPlan plan={plan} />}
    {!scriptMode && view === "data" && result && <section aria-label="MySQL 실행 결과">
      <div className="panel-heading"><h3>실행 결과</h3><span>{result.statement.scope} · {result.statement.database ?? "기본 DB 선택 안 됨"}</span></div>
      <p className="form-note mysql-table-note" role="status">{number.format(result.data.rows.length)}행{result.data.more_rows && " 표시 · 추가 행 있음"}
        {result.data.more_columns && " · 앞 128개 열"} · {number.format(result.data.elapsed_ms)} ms</p>
      <div className="mysql-sql-actions">
        <DatabaseStatistics find={gridFind} engine="mysql" data={result.data} disabled={busy} />
        <button type="button" className="secondary small" disabled={busy || !!draft} onClick={() => {
          if (!result.parameterFields.length) exportResult(result.statement, []);
          else {
            setReadyKey(null);
            setDraft({ statement: result.statement, action: "export", parameters: result.parameterFields.map(field => ({ ...field, value: "" })) });
          }
        }}><Download size={14} aria-hidden /> 결과 내보내기</button>
      </div>
      <DatabasePreviewGrid find={gridFind} columns={result.data.columns} rows={result.data.rows} label="MySQL SQL 결과 표" />
    </section>}
  </section>;
}

function bindings(values: Parameter[]): MysqlSqlBinding[] {
  return values.map(({ kind, value }) => kind === "null" ? { kind } : { kind, value });
}
