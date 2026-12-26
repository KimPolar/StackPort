import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { AlertTriangle, CheckCircle2, History, RefreshCw, Search, Trash2 } from "lucide-react";
import { editAction, editActive, editEngines, editGuidance, editRange, editStates, filterEdits, type EditEntry } from "./editHistory";
import "./editHistory.css";

function time(entry: EditEntry) {
  return new Date(entry.started_at).toLocaleTimeString("ko-KR", { hour12: false });
}

function ResultLabel({ entry }: { entry: EditEntry }) {
  const ok = entry.status === "committed";
  const Icon = ok ? CheckCircle2 : editActive(entry) ? History : AlertTriangle;
  return <span className="edit-history-result" data-tone={ok ? "success" : editActive(entry) ? "pending" : "warning"}>
    <Icon aria-hidden size={13} />{editStates[entry.status]}
  </span>;
}

function Details({ entry, name }: { entry: EditEntry; name?: string }) {
  const guidance = editGuidance(entry);
  const { status, affected_rows: affected } = entry;
  const rangeLabel = entry.operation === "sqlite.grid.update" || entry.operation === "postgres.edit.grid"
    ? "선택 목록" : "입력 순서";
  return <section className="edit-history-detail" aria-label="편집 상세">
    <header>
      <div><h2>{editAction(entry.operation)} <span className={"environment " + entry.environment.toLowerCase()}>{entry.environment}</span></h2>
        <p>{editEngines[entry.engine]} · {name ?? entry.profile_id}</p>
      </div>
      <ResultLabel entry={entry} />
    </header>
    <dl>
      <div><dt>테이블</dt><dd>{entry.table}</dd></div>
      <div><dt>시작</dt><dd>{new Date(entry.started_at).toLocaleString("ko-KR")} · {entry.elapsed_ms.toLocaleString("ko-KR")} ms</dd></div>
      <div><dt>적용 범위</dt><dd>{entry.planned_rows.toLocaleString("ko-KR")}행{affected !== null && " · 반영 " + affected.toLocaleString("ko-KR") + "행"}</dd></div>
      <div><dt>트랜잭션</dt><dd>{entry.transaction_started
        ? "명시적 트랜잭션 · 행별 자동 커밋 없음" : editActive(entry) ? "시작 대기" : "시작되지 않음"}</dd></div>
    </dl>
    <div className="edit-history-message" data-warning={!editActive(entry) && status !== "committed"}>
      <strong>{guidance.title}</strong>
      {entry.first_row !== null && !editActive(entry) && <span> · {rangeLabel} {editRange(entry.first_row, entry.row_count)}</span>}
      <p>{guidance.help}</p>
    </div>
    <h3>실행 SQL</h3>
    <p>행 데이터와 키 값은 매개변수로 표시합니다.</p>
    <div className="edit-history-sql">
      {entry.transaction_started && <code>{entry.engine === "sqlite" ? "BEGIN IMMEDIATE" :
        entry.engine === "postgres" ? "BEGIN" : "START TRANSACTION READ WRITE"}</code>}
      {entry.statements.map((statement, index) => <div key={index}>
        {statement.rows > 0 && <span>{rangeLabel} {editRange(statement.first_row, statement.rows * statement.repetitions)}
          {statement.repetitions > 1 && " · 같은 SQL " + statement.repetitions.toLocaleString("ko-KR") + "회"}</span>}
        <pre>{statement.sql}</pre>
        {statement.truncated && <span>표시 한도를 넘어 뒷부분을 생략했습니다.</span>}
      </div>)}
      {entry.omitted > 0 && <p>표시 한도를 넘은 SQL {entry.omitted.toLocaleString("ko-KR")}건을 생략했습니다.</p>}
      {!entry.statements.length && !editActive(entry) && <p>변경 SQL을 보내기 전에 중단됐습니다.</p>}
      {entry.commit_attempted && <code>COMMIT{status === "unknown" ? " · 응답 미확인" : status === "rolled_back" ? " · 실패" : ""}</code>}
      {status === "rolled_back" && <code>ROLLBACK · 전체 변경 취소 확인</code>}
    </div>
  </section>;
}

export function EditHistoryView({ names }: { names: Map<string, string> }) {
  const [entries, setEntries] = useState<EditEntry[]>([]);
  const [selectedId, select] = useState<string>();
  const [engine, setEngine] = useState("");
  const [result, setResult] = useState("");
  const [query, setQuery] = useState("");
  const [clearIds, confirm] = useState<string[]>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(true);
  const serial = useRef(0);

  async function refresh(ids?: string[]) {
    const request = ++serial.current;
    setBusy(true);
    setError("");
    try {
      const next = ids ? await invoke<EditEntry[]>("clear_edit_history", { ids })
        : await invoke<EditEntry[]>("list_edit_history");
      if (request === serial.current) {
        setEntries(next);
        confirm(undefined);
      }
    } catch {
      if (request === serial.current) setError(ids ? "기록을 지우지 못했습니다." : "기록을 불러오지 못했습니다.");
    } finally {
      if (request === serial.current) setBusy(false);
    }
  }

  useEffect(() => {
    void refresh();
    return () => { serial.current++; };
  }, []);

  useEffect(() => {
    if (busy || clearIds || error || !entries.some(editActive)) return;
    const timer = setTimeout(() => void refresh(), 1500);
    return () => clearTimeout(timer);
  }, [entries, busy, clearIds, error]);

  const visible = filterEdits(entries, names, query, engine, result);
  const selected = visible.find(entry => entry.id === selectedId) ?? visible[0];
  const finished = visible.filter(entry => !editActive(entry));
  return <section className="edit-history" aria-label="행 편집 기록" aria-busy={busy}>
    <div className="edit-history-tools">
      <label><Search size={15} aria-hidden /><input type="search" aria-label="편집 기록 검색" placeholder="연결, 테이블, 작업 검색"
        value={query} disabled={!!clearIds} onChange={e => setQuery(e.target.value)} /></label>
      <select aria-label="데이터베이스 종류" value={engine} disabled={!!clearIds} onChange={e => setEngine(e.target.value)}>
        <option value="">모든 DB</option>
        {Object.entries(editEngines).map(([key, name]) => <option key={key} value={key}>{name}</option>)}
      </select>
      <select aria-label="편집 결과" value={result} disabled={!!clearIds} onChange={e => setResult(e.target.value)}>
        <option value="">모든 결과</option><option value="attention">확인 필요</option>
        {Object.entries(editStates).map(([key, name]) => <option key={key} value={key}>{name}</option>)}
      </select>
      <button className="secondary small" disabled={busy || !!clearIds} onClick={() => void refresh()}><RefreshCw aria-hidden size={14} />새로고침</button>
      <button className="secondary small" disabled={busy || !!clearIds || !finished.length}
        onClick={() => confirm(finished.map(entry => entry.id))}><Trash2 aria-hidden size={14} />기록 지우기</button>
    </div>
    {clearIds && <div role="group" aria-label="기록 지우기 확인" className="edit-history-confirm">
      <span>현재 목록에서 종료된 기록 {clearIds.length}건을 지울까요? DB와 감사 기록은 유지됩니다.</span>
      <button className="secondary small" disabled={busy} onClick={() => confirm(undefined)}>취소</button>
      <button className="danger small" disabled={busy} onClick={() => void refresh(clearIds)}>지우기</button>
    </div>}
    {error && <p role="alert" className="form-error">{error}</p>}
    <p className="edit-history-summary">{visible.length}건 · 현재 앱에서 최근 100건까지 보관합니다. 앱을 종료하면 기록이 사라집니다.</p>
    {!selected ? <div className="edit-history-empty"><History size={23} aria-hidden />
      {busy ? "편집 기록을 불러오는 중…" : error ? "새로고침으로 다시 시도하세요." :
        entries.length ? "검색 조건에 맞는 편집 기록이 없습니다." : "행 변경을 적용하면 여기에 결과가 표시됩니다."}</div> :
      <div className="edit-history-content">
        <div role="group" className="edit-history-list" aria-label="편집 목록">
          {visible.map(entry => <button type="button" key={entry.id} aria-pressed={entry.id === selected.id}
            onClick={() => select(entry.id)}>
            <span><strong title={entry.table}>{entry.table}</strong><ResultLabel entry={entry} /></span>
            <span><span>{editEngines[entry.engine]} · {editAction(entry.operation)} · {entry.planned_rows.toLocaleString("ko-KR")}행</span>
              <time>{time(entry)}</time></span>
          </button>)}
        </div>
        <Details key={selected.id} entry={selected} name={names.get(selected.profile_id)} />
      </div>}
  </section>;
}
