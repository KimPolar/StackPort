import { useEffect, useRef, useState } from "react";
import { Eye, EyeOff, FilePlus2, Search, Trash2 } from "lucide-react";
import { Dialog } from "./Dialog";
import { filterSqlHistory, sqlHistoryScopeLabels, sqlHistoryStatusLabels, type HistoryStatus, type SqlHistoryEntry } from "./sqlHistory";
import type { HistoryMinutes, HistoryPolicy } from "./sqlHistorySession";
import "./sqlHistoryDialog.css";

const time = new Intl.DateTimeFormat("ko-KR", { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit" });
const number = new Intl.NumberFormat("ko-KR");
const sourceNote = {
  masked_only: "이 기록은 값을 가린 미리보기로 보관했습니다.",
  scope_unknown: "실행 범위를 확인할 수 없어 실행 정보만 남겼습니다.",
  too_long: "긴 SQL은 실행 정보만 남겼습니다.",
  secret: "자격 증명이 포함된 것으로 보여 SQL을 보관하지 않았습니다.",
};
const transaction = {
  cleanup_confirmed: "세션 종료 시 남은 트랜잭션 정리 확인",
  none_open: "종료 시 열린 트랜잭션 없음",
  rolled_back: "종료 시 남은 트랜잭션 롤백",
  unknown: "남은 트랜잭션의 정리 여부를 확인할 수 없습니다.",
  not_started: "트랜잭션 시작 전",
};

function title(entry: SqlHistoryEntry) {
  return sqlHistoryScopeLabels[entry.scope] + " · " + sqlHistoryStatusLabels[entry.outcome.status];
}

export function SqlHistoryDialog({ connection, entries, policy, onPolicy, onOpen, onClear, onRemove, onClose }: {
  connection: string;
  entries: SqlHistoryEntry[];
  policy: HistoryPolicy;
  onPolicy: (policy: HistoryPolicy) => void;
  onOpen: (sql: string) => void;
  onClear: () => void;
  onRemove: (id: number) => void;
  onClose: () => void;
}) {
  const search = useRef<HTMLInputElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const [term, setTerm] = useState("");
  const [status, setStatus] = useState<HistoryStatus | "">("");
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [revealedId, setRevealedId] = useState<number | null>(null);
  const [confirm, setConfirm] = useState<"all" | number | null>(null);
  const visible = filterSqlHistory(entries, term, status);
  const selected = visible.find(entry => entry.id === selectedId) ?? visible[0];
  const revealed = selected?.id === revealedId && selected.sql !== null;
  const { minutes, mode } = policy;

  useEffect(() => {
    if (revealedId === null) return;
    const hide = () => setRevealedId(null);
    if (!revealed) { hide(); return; }
    const timer = window.setTimeout(hide, 30_000);
    window.addEventListener("blur", hide);
    document.addEventListener("visibilitychange", hide);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("blur", hide);
      document.removeEventListener("visibilitychange", hide);
    };
  }, [revealed, revealedId]);

  useEffect(() => {
    if (confirm !== null) cancel.current?.focus();
  }, [confirm]);

  function filter(value: string, status: HistoryStatus | "") {
    setTerm(value);
    setStatus(status);
    setRevealedId(null);
    setSelectedId(null);
  }
  function changePolicy(update: Partial<HistoryPolicy>) {
    setRevealedId(null);
    onPolicy({ ...policy, ...update });
  }
  function ask(target: "all" | number) {
    setRevealedId(null);
    setConfirm(target);
  }
  function resume() {
    setConfirm(null);
    requestAnimationFrame(() => search.current?.focus());
  }
  const outcome = selected?.outcome;
  return <Dialog title="최근 SQL" className="sql-history" initialFocus={search} busy={false} interceptEscape={confirm !== null}
    role={confirm !== null ? "alertdialog" : undefined} describedBy={confirm !== null ? "sql-history-clear-description" : undefined}
    onClose={confirm !== null ? resume : onClose}>
    {confirm !== null ? <div className="sql-history-confirm">
      <p id="sql-history-clear-description"><strong>{connection}</strong> 연결에서 {confirm === "all"
        ? "검색 조건에 관계없이 실행 기록 전체를 지웁니다. 실행 중인 요청도 기록에 남지 않습니다."
        : "선택한 실행 기록 한 건을 지웁니다."}</p>
      <div className="dialog-actions">
        <button ref={cancel} type="button" className="secondary" onClick={resume}>취소</button>
        <button type="button" className="danger" onClick={() => {
          if (confirm === "all") { onClear(); filter("", ""); }
          else { onRemove(confirm); setSelectedId(null); }
          resume();
        }}>기록 지우기</button>
      </div>
    </div> : <>
      <div className="sql-history-connection">
        <strong>{connection}</strong>
        <span>{entries.length} / 30건</span>
        <button type="button" className="secondary small" disabled={!entries.length} onClick={() => ask("all")}>
          <Trash2 size={13} aria-hidden />이 연결 기록 지우기
        </button>
      </div>
      <div className="sql-history-settings">
        <label><input type="checkbox" checked={mode !== "off"}
          onChange={event => changePolicy({ mode: event.target.checked ? "masked" : "off" })} />실행 기록 수집</label>
        <label><input type="checkbox" disabled={mode === "off"} checked={mode === "source"}
          aria-describedby="sql-history-source-note" onChange={event => changePolicy({ mode: event.target.checked ? "source" : "masked" })} />
          이 연결의 SQL 원문 보관</label>
        <label>보관 기간<select value={minutes} onChange={event => changePolicy({ minutes: Number(event.target.value) as HistoryMinutes })}>
          <option value={0}>앱 종료까지</option><option value={15}>15분</option><option value={60}>1시간</option>
        </select></label>
        <p id="sql-history-source-note">{mode === "off" ? "수집을 중지하고 기존 원문을 지웠습니다. 실행 정보는 보관 기간이 지나면 사라집니다."
          : mode === "source" ? "이후 실행하는 SQL에 직접 쓴 값도 보관합니다. 원문 보관이나 수집을 끄면 이 연결의 원문이 모두 지워집니다."
            : "SQL의 값과 이름을 가려 메모리에만 보관합니다. 앱을 종료하면 기록과 설정이 사라집니다."}</p>
      </div>
      {!!entries.length && <div className="sql-history-filter">
        <label><Search size={15} aria-hidden /><input type="search" ref={search} value={term} maxLength={160}
          aria-label="실행 기록 검색" placeholder="가린 SQL, 실행 범위 검색" onChange={event => filter(event.target.value, status)} /></label>
        <select aria-label="실행 결과 필터" value={status} onChange={event => filter(term, event.target.value as HistoryStatus | "")}>
          <option value="">모든 결과</option>
          {Object.entries(sqlHistoryStatusLabels).map(([key, name]) => <option key={key} value={key}>{name}</option>)}
        </select>
        <span role="status">{visible.length}건</span>
      </div>}
      {!selected || !outcome ? <div className="sql-history-empty">
        <p role="status">{entries.length ? "검색 조건에 맞는 기록이 없습니다." : "이 연결의 최근 실행 기록이 없습니다."}</p>
        {entries.length > 0 && <button type="button" className="secondary small" onClick={() => filter("", "")}>필터 초기화</button>}
      </div> : <div className="sql-history-layout">
        <ul className="sql-history-list" aria-label="실행 기록 목록">
          {visible.map(entry => <li key={entry.id}>
            <button type="button" aria-pressed={entry.id === selected.id} onClick={() => { setSelectedId(entry.id); setRevealedId(null); }}>
              <strong data-result={entry.outcome.status}>{title(entry)}</strong>
              <time dateTime={new Date(entry.startedAt).toISOString()}>{time.format(entry.startedAt)}</time>
              <code>{entry.masked}</code>
            </button>
          </li>)}
        </ul>
        <section className="sql-history-detail" aria-label="실행 상세">
          <div className="sql-history-top">
            <strong data-result={outcome.status}>{title(selected)}</strong>
            <button type="button" className="icon-button" aria-label="이 기록 지우기" title="이 기록 지우기"
              onClick={() => ask(selected.id)}><Trash2 size={15} aria-hidden /></button>
          </div>
          <div className="sql-history-meta">
            <span>{time.format(selected.startedAt)}</span>
            {outcome.elapsedMs !== undefined && <span>{number.format(outcome.elapsedMs)} ms</span>}
            {outcome.database && <span>기본 데이터베이스 {outcome.database}</span>}
            {outcome.displayedRows !== undefined && <span>화면에 {number.format(outcome.displayedRows)}개 행</span>}
            {outcome.affectedRows !== undefined && <span>영향받은 행 {number.format(outcome.affectedRows)}개</span>}
            {outcome.batch && <span>{outcome.batch.total}개 문장 중 {outcome.batch.finished}개 완료</span>}
            {outcome.errorLine != null && <span>오류 위치 {outcome.errorLine}행</span>}
            {outcome.transaction && <span>{transaction[outcome.transaction]}</span>}
            {outcome.interrupted != null && <span>{outcome.interrupted ? "서버 중단 확인" : "서버 중단 미확인"}</span>}
          </div>
          <pre key={selected.id} aria-label={revealed ? "실행한 SQL 원문" : "값을 가린 SQL"} tabIndex={0}>{revealed ? selected.sql : selected.masked}</pre>
          {selected.sql === null ? <p>{sourceNote[selected.withheld ?? "masked_only"]}</p> : <>
            <div className="sql-history-buttons">
              <button type="button" className="secondary small"
                onClick={() => setRevealedId(revealed ? null : selected.id)}>
                {revealed ? <><EyeOff size={14} aria-hidden />원문 다시 가리기</> : <><Eye size={14} aria-hidden />SQL 원문 표시</>}
              </button>
              <button type="button" className="primary small" onClick={() => onOpen(selected.sql!)}>
                <FilePlus2 size={14} aria-hidden />새 탭에서 열기
              </button>
            </div>
            {revealed && <p role="status">30초가 지나거나 창을 벗어나면 원문을 다시 가립니다.</p>}
          </>}
        </section>
      </div>}
    </>}
  </Dialog>;
}
