import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { createPortal } from "react-dom";
import { AlertTriangle, Database, Search, Square } from "lucide-react";
import { Dialog } from "./Dialog";
import type { TableQueryClauses } from "./TableQueryControls";
import { createSearchRequest, type SearchEngine } from "./databaseSearchRequest";
import "./databaseValueSearch.css";

type Hit = {
  schema: string; table: string; kind: string; column: string; excerpt: string;
  keys: { column: string; kind: "integer" | "text" | "real"; value: string }[];
  schema_id: number | null; object_id: number | null; catalog_id: string | null; engine: string | null;
};
type Report = {
  hits: Hit[]; scanned_tables: number; skipped_tables: number; skipped_columns: number;
  oversized_cells: number; truncated: boolean;
};
type Props = {
  id: string; engine: SearchEngine; connection: string; current?: string;
  onOpen: (hit: Hit, query: TableQueryClauses) => void;
};

export function DatabaseValueSearch(props: Props) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  return <>
    <button ref={trigger} type="button" className={props.engine === "sqlite" ? "secondary" : "secondary small"}
      aria-haspopup="dialog" onClick={() => setOpen(true)}>
      <Search size={14} aria-hidden /> 데이터 검색
    </button>
    {open && createPortal(<ValueSearchDialog {...props} close={() => {
      setOpen(false);
      requestAnimationFrame(() => trigger.current?.focus({ preventScroll: true }));
    }} onOpen={(hit, filters) => {
      setOpen(false);
      props.onOpen(hit, filters);
    }} />, document.body)}
  </>;
}

function ValueSearchDialog({ engine, connection, id, current, onOpen, close }: Props & { close: () => void }) {
  const input = useRef<HTMLInputElement>(null);
  const resultsId = useId();
  const [term, setTerm] = useState("");
  const [scope, setScope] = useState(current ?? "");
  const [table, setTable] = useState("");
  const [column, setColumn] = useState("");
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [whole, setWhole] = useState(false);
  const [report, setReport] = useState<Report | null>(null);
  const [error, setError] = useState("");
  const tooLong = [term, table, column].some(value => value.length > 256 || (value.length > 128 && [...value].length > 128));
  const [state, setState] = useState<"ready" | "busy" | "stopping" | "cancelled">("ready");
  const running = state === "busy" || state === "stopping";
  const active = useRef<ReturnType<typeof createSearchRequest> | null>(null);

  useEffect(() => () => {
    active.current?.cancel();
    active.current = null;
  }, [engine, id]);

  function reset() {
    setReport(null);
    setState("ready");
    setError("");
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (active.current || !term || tooLong) return;
    const task = createSearchRequest(engine, id);
    active.current = task;
    setState("busy");
    setReport(null);
    setError("");
    try {
      const input = { schema: scope || null, table, column, term, case_sensitive: caseSensitive, whole };
      const data = await task.run<Report>(`search_${engine}_values`, { input });
      if (task === active.current) {
        setReport(data);
        setState(data ? "ready" : "cancelled");
      }
    } catch (cause) {
      if (task === active.current) {
        setError(String(cause));
        setState("ready");
      }
    } finally {
      if (task === active.current) active.current = null;
    }
  }

  function open(hit: Hit) {
    onOpen(hit, {
      filters: hit.keys.map(({ column, kind, value }) => ({ column, condition: { kind: "eq", value: { kind, value } } })),
      conjunction: "all", sort: [],
    });
  }

  return <Dialog title="데이터 검색" className="value-search" initialFocus={input} busy={false} onClose={close}>
    <form onSubmit={submit}>
      <div className="value-search-target"><Database size={14} aria-hidden /><strong>{connection}</strong></div>
      <fieldset disabled={running} onChange={reset}>
        <div className="value-search-line">
          <label><Search size={16} aria-hidden />
            <input ref={input} type="search" required aria-label="찾을 값" placeholder="찾을 값 입력"
              autoComplete="off" spellCheck={false} value={term} onChange={e => setTerm(e.target.value)} /></label>
          <button type="submit" className="primary" disabled={!term || tooLong}>검색</button>
        </div>
        <div className="value-search-scope">
          {engine !== "sqlite" && <label className="field">검색 범위<select value={scope} aria-label="검색 범위" onChange={e => setScope(e.target.value)}>
            <option value="">{engine === "mysql" ? "모든 데이터베이스" : "모든 스키마"}</option>
            {current && <option value={current}>{current}</option>}
          </select></label>}
          <label className="field">테이블 이름<input aria-label="테이블 이름" placeholder="모든 테이블"
            autoComplete="off" value={table} onChange={e => setTable(e.target.value)} /></label>
          <label className="field">열 이름<input aria-label="열 이름" placeholder="모든 열"
            autoComplete="off" value={column} onChange={e => setColumn(e.target.value)} /></label>
        </div>
        <div className="value-search-options">
          <label><input type="checkbox" checked={caseSensitive} onChange={e => setCaseSensitive(e.target.checked)} /> 대소문자 구분</label>
          <label><input type="checkbox" checked={whole} onChange={e => setWhole(e.target.checked)} /> 셀 전체 일치</label>
        </div>
      </fieldset>
    </form>
    <div className="value-search-status">
      <span role="status">{running ? state === "stopping" ? "중단하는 중…" : "테이블을 검색하는 중…" :
        state === "cancelled" ? "검색을 중단했습니다." :
        tooLong ? "찾을 값과 테이블·열 이름은 각각 128자까지 입력할 수 있습니다." :
        report ? <><strong>{report.hits.length ? `일치하는 셀 ${report.hits.length}개` : "확인한 범위에 일치하는 셀이 없습니다."}</strong>
          <span>테이블 {report.scanned_tables}개 검색</span></> : !error && (engine === "snowflake"
            ? "현재 웨어하우스에서 테이블을 조회합니다. 범위를 좁히면 조회량을 줄일 수 있습니다."
            : "일반 테이블의 값을 검색합니다.")}</span>
      {running && <button type="button" className="secondary small" disabled={state === "stopping"}
        onClick={() => { if (active.current) { setState("stopping"); active.current.cancel(); } }}>
        <Square size={12} aria-hidden /> 검색 중단
      </button>}
      {error && <span role="alert">{error}</span>}
    </div>
    {report && (report.truncated || report.skipped_tables > 0 || report.skipped_columns > 0) &&
      <div className="data-search-warning" role="status">
        <AlertTriangle size={15} aria-hidden /><span>
          {report.oversized_cells > 0 && `크기 제한을 넘는 텍스트 셀 ${report.oversized_cells.toLocaleString("ko-KR")}개 제외. `}
          {report.skipped_tables > 0 && `테이블 ${report.skipped_tables}개 제외. `}
          {report.skipped_columns > 0 && `열 ${report.skipped_columns}개 제외. `}
          {report.truncated && "일부 결과만 표시했습니다. 테이블이나 열 이름으로 검색 범위를 줄이세요."}
        </span>
      </div>}
    {report && report.hits.length > 0 &&
      <div className="value-search-table" role="region" aria-label="검색 결과 스크롤" tabIndex={0}>
        <table aria-label="일치하는 셀">
          <thead><tr><th scope="col">테이블</th><th scope="col">열</th><th scope="col">일치한 값</th>
            <th scope="col">기본 키</th><th scope="col">이동</th></tr></thead>
          <tbody>{report.hits.map((hit, index) => <tr key={index}>
            <td id={`${resultsId}-table-${index}`}>{engine !== "sqlite" && <small>{hit.schema}</small>}<strong>{hit.table}</strong></td>
            <td id={`${resultsId}-column-${index}`}>{hit.column}</td>
            <td><Match value={hit.excerpt} term={term} caseSensitive={caseSensitive} /></td>
            <td id={`${resultsId}-keys-${index}`}>{hit.keys.length ? hit.keys.map(key => <div key={key.column}>{key.column} = {key.value}</div>) : <span aria-hidden>—</span>}</td>
            <td><button type="button" className="secondary small" onClick={() => open(hit)}
              aria-describedby={`${resultsId}-table-${index} ${resultsId}-column-${index} ${resultsId}-keys-${index}`}>
              {hit.keys.length ? "행 열기" : "테이블 열기"}</button></td>
          </tr>)}</tbody>
        </table>
      </div>}
    <footer>{report?.hits.length ? (engine === "snowflake"
      ? "Snowflake 결과는 해당 테이블의 미리보기로 이동합니다."
      : "기본 키로 행을 특정할 수 없으면 테이블을 엽니다.") :
      "뷰·시스템 테이블·NULL·바이너리는 제외합니다. 최대 256개 테이블에서 각 128개 열을 검색하고 결과는 200개까지 표시합니다."}</footer>
  </Dialog>;
}

function Match({ value, term, caseSensitive }: { value: string; term: string; caseSensitive: boolean }) {
  const escaped = term.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");
  const parts = value.split(new RegExp(`(${escaped})`, caseSensitive ? "u" : "iu"));
  return <>{parts.map((part, i) => i % 2 ? <mark key={i}>{part}</mark> : part)}</>;
}
