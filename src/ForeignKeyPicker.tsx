import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { invoke } from "@tauri-apps/api/core";
import { ArrowRight, ChevronLeft, ChevronRight, Link2, Search, Square } from "lucide-react";
import { Dialog } from "./Dialog";
import { createSearchRequest } from "./databaseSearchRequest";
import "./foreignKeyPicker.css";

type Source =
  | { engine: "sqlite"; id: string; table: string }
  | { engine: "postgres"; id: string; object: number }
  | { engine: "mysql"; id: string; database: string; table: string };
type Reference = {
  id: string; schema: string; table: string; columns: string[]; target_columns: string[];
};
type Value = { kind: "text" | "integer" | "real"; value: string };
type Row = { values: Value[]; labels: (string | null)[] };
type Page = { labels: string[]; rows: Row[]; has_next: boolean; skipped: number };
export type LinkedValue = Value & { column: string };
type Apply = (changes: LinkedValue[]) => void | Promise<void>;

// Only one metadata read per editor, regardless of how many fields it displays.
export function useForeignKeys(source: Source | null) {
  const key = source ? JSON.stringify(source) : "";
  const [catalog, setCatalog] = useState<{ key: string; references: Reference[]; failed: boolean }>();
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    if (!key) return;
    let live = true;
    const { engine, ...args } = JSON.parse(key) as Source;
    invoke<Reference[]>(engine + "_foreign_keys", args).then(
      references => { if (live) setCatalog({ key, references, failed: false }); },
      () => { if (live) setCatalog({ key, references: [], failed: true }); },
    );
    return () => { live = false; };
  }, [key, retry]);
  const current = catalog?.key === key ? catalog : null;
  const notice = current?.failed && <div className="fk-missing" role="status">
    참조 목록을 불러오지 못했습니다.
    <button type="button" className="secondary small" onClick={() => {
      setCatalog(undefined);
      setRetry(v => v + 1);
    }}>다시 시도</button>
  </div>;
  return { source, references: current?.references ?? [], notice };
}

type Picker = ReturnType<typeof useForeignKeys>;
type Options = { source: Source; references: Reference[]; apply: Apply; close: () => void };

export function ForeignKeyAction({ picker, column, editable, apply, disabled }: {
  picker: Picker; column: string; editable: string[]; apply: Apply; disabled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const references = picker.references.filter(fk => fk.columns.includes(column)
    && fk.columns.every(name => editable.includes(name)));
  if (!picker.source || !references.length) return null;
  function close() {
    setOpen(false);
    requestAnimationFrame(() => trigger.current?.focus({ preventScroll: true }));
  }
  return <>
    <button type="button" className="secondary small fk-action" ref={trigger} aria-haspopup="dialog"
      aria-label={column + " 참조 행 선택"} onClick={() => setOpen(true)} disabled={disabled}>
      <Link2 size={14} aria-hidden /> 참조 행 선택
    </button>
    {open && createPortal(<PickerDialog source={picker.source} references={references} apply={apply} close={close} />, document.body)}
  </>;
}

const target = (fk: Reference) => fk.schema + "." + fk.table;
const display = (value: string | null) => value === null ? "NULL" : value === "" ? "(빈 문자열)" : value;

function PickerDialog({ source, references, apply, close }: Options) {
  const input = useRef<HTMLInputElement>(null);
  const active = useRef<ReturnType<typeof createSearchRequest> | null>(null);
  const [index, setIndex] = useState(0);
  const [text, setText] = useState("");
  const [page, setPage] = useState(0);
  const [result, setResult] = useState<Page | null>(null);
  const [error, setError] = useState("");
  const [state, setState] = useState<"reading" | "stopping" | "stopped" | "ready" | "applying">("reading");
  const reference = references[index];
  const reading = state === "reading" || state === "stopping";
  const busy = reading || state === "applying";
  const tooLong = text.length > 256 || (text.length > 128 && [...text].length > 128);

  async function read(fk: Reference, term: string, next: number) {
    if (active.current) return;
    const { engine, id, ...args } = source;
    const task = createSearchRequest(engine, id);
    active.current = task;
    setState("reading");
    setPage(next);
    setResult(null);
    setError("");
    try {
      const data = await task.run<Page>(engine + "_foreign_key_page", {
        ...args, input: { reference: fk, term, page: next },
      });
      if (active.current === task) {
        setResult(data);
        setState(data ? "ready" : "stopped");
      }
    } catch (cause) {
      if (active.current === task) {
        setError(String(cause));
        setState("ready");
      }
    } finally {
      if (active.current === task) active.current = null;
    }
  }

  useEffect(() => {
    let live = true;
    queueMicrotask(() => { if (live) void read(references[0], "", 0); });
    return () => { live = false; active.current?.cancel(); active.current = null; };
  }, []);

  async function choose(row: Row) {
    if (busy || row.values.length !== reference.columns.length) return;
    setState("applying");
    try {
      await apply(row.values.map((cell, i) => ({ column: reference.columns[i], ...cell })));
      close();
    } catch (cause) {
      setState("ready");
      setError(String(cause));
    }
  }

  return <Dialog className="fk-picker" title="참조 행 선택" initialFocus={input} onClose={close} busy={state === "applying"}>
    <div className="fk-source">
      {references.length > 1 ? <select aria-label="참조 관계" disabled={busy} value={index} onChange={event => {
        const i = Number(event.target.value);
        setIndex(i);
        setText("");
        void read(references[i], "", 0);
      }}>{references.map((fk, i) => <option key={fk.id} value={i}>{target(fk)} · {fk.target_columns.join(", ")}</option>)}</select>
        : <strong>{target(reference)}</strong>}
      <div>{reference.columns.map((name, i) => <span key={name}>{reference.target_columns[i]}
        <ArrowRight size={13} aria-hidden />{name}</span>)}</div>
    </div>
    <form onSubmit={event => {
      event.preventDefault();
      event.stopPropagation();
      if (!busy && !tooLong) void read(reference, text, 0);
    }}>
      <label><Search size={16} aria-hidden />
        <input type="search" ref={input} aria-label="참조 행 검색" placeholder="키 또는 표시된 열에서 검색" autoComplete="off"
          readOnly={busy} value={text} onChange={e => {
            setText(e.target.value); setResult(null); setPage(0); setState("ready"); setError("");
          }} />
      </label>
      {reading ? <button type="button" className="secondary" disabled={state === "stopping"}
        onClick={() => { active.current?.cancel(); setState("stopping"); }}>
        <Square size={12} aria-hidden /> 중단</button> :
        <button type="submit" className="primary" disabled={busy || tooLong}>검색</button>}
    </form>
    <div className="fk-feedback">
      {error ? <span role="alert">{error}</span> : <span role="status">{tooLong ? "검색어는 128자까지 입력하세요." :
        state === "reading" ? "참조 행을 불러오는 중…" : state === "stopping" ? "중단하는 중…" :
        state === "stopped" ? "조회를 중단했습니다." : state === "applying" ? "편집할 열을 확인하는 중…" :
        result ? <>
          {result.rows.length ? `${result.rows.length}행 표시` : "선택할 수 있는 행이 없습니다."}
          {result.skipped > 0 && ` · 키를 사용할 수 없는 행 ${result.skipped}개 제외`}
        </> : "Enter를 눌러 검색하세요."}</span>}
      {result && <div>
        <button className="icon-button" type="button" aria-label="이전 참조 행 페이지"
          disabled={busy || page === 0} onClick={() => void read(reference, text, page - 1)}><ChevronLeft size={16} /></button>
        <span>{page + 1}페이지</span>
        <button className="icon-button" type="button" aria-label="다음 참조 행 페이지"
          disabled={busy || !result.has_next} onClick={() => void read(reference, text, page + 1)}><ChevronRight size={16} /></button>
      </div>}
    </div>
    {result && result.rows.length > 0 && <div className="fk-scroll" tabIndex={0} role="region" aria-label="참조 행 스크롤">
      <table aria-label="참조 행 목록">
        <thead><tr><th scope="col">참조 키</th>{result.labels.map(label => <th key={label} scope="col">{label}</th>)}<th scope="col">선택</th></tr></thead>
        <tbody>{result.rows.map((row, i) => <tr key={i}>
          <td id={`fk-key-${i}`}>{row.values.map((cell, j) => <div key={j}><small>{reference.target_columns[j]}</small> {display(cell.value)}</div>)}</td>
          {row.labels.map((value, j) => <td key={j} data-label={result.labels[j]}>{display(value)}</td>)}
          <td><button className="secondary small" type="button" disabled={busy} aria-describedby={`fk-key-${i}`}
            onClick={() => void choose(row)}>선택</button></td>
        </tr>)}</tbody>
      </table>
    </div>}
    <footer>{reference.columns.length > 1 ? `선택한 행의 키 ${reference.columns.length}개를 초안에 함께 입력합니다.` :
      "선택한 값은 편집 초안에 입력됩니다."}</footer>
  </Dialog>;
}
