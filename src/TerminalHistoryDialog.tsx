import { useId, useRef, useState, useSyncExternalStore } from "react";
import { ArrowRightToLine, EyeOff, History, Search, ShieldAlert, Trash2 } from "lucide-react";
import { Dialog } from "./Dialog";
import { filterHistory, type HistoryEntry, type TerminalHistoryStore } from "./terminalHistory";
import "./terminalHistoryDialog.css";

const time = new Intl.DateTimeFormat("ko-KR", { hourCycle: "h23", hour: "2-digit", minute: "2-digit", second: "2-digit" });
type Filter = Parameters<typeof filterHistory>[2];

export function TerminalHistoryDialog({ store, scopeKey, session, scopeLabel, target, production, available, onInsert, onClose }: {
  store: TerminalHistoryStore;
  scopeKey: string;
  session: string;
  scopeLabel: string;
  target: string;
  production: boolean;
  available: boolean;
  onInsert: (entry: HistoryEntry) => boolean;
  onClose: () => void;
}) {
  const { enabled, entries } = useSyncExternalStore(store.subscribe, () => store.get(scopeKey));
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<Filter>("all");
  const [selectedId, setSelectedId] = useState<number | null>(() => entries[0]?.id ?? null);
  const [confirmClear, setConfirmClear] = useState(false);
  const [failed, setFailed] = useState(false);
  const search = useRef<HTMLInputElement>(null);
  const toggle = useRef<HTMLInputElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const [initialFocus] = useState(entries.length ? search : toggle);
  const description = useId();
  const warning = useId();
  const matches = filterHistory(entries, query, filter, session);
  const selected = matches.find(item => item.id === selectedId) ?? matches[0];

  function select(id: number | null) {
    setSelectedId(id);
    setFailed(false);
  }

  function insert() {
    if (!selected?.command || !available) return;
    if (onInsert(selected)) onClose();
    else setFailed(true);
  }

  function clear() {
    store.clear(scopeKey);
    setQuery("");
    setFilter("all");
    select(null);
    setConfirmClear(false);
    requestAnimationFrame(() => toggle.current?.focus());
  }

  return <Dialog title="터미널 명령 기록" className={entries.length ? "terminal-history" : "terminal-history is-empty"} busy={false} onClose={onClose}
    initialFocus={initialFocus}>
    <div className="terminal-history-body">
      <div className="terminal-history-intro">
        <div className="terminal-history-scope">
          <History size={16} aria-hidden />
          <strong title={scopeLabel}>{scopeLabel}</strong>
          <label><input ref={toggle} type="checkbox" checked={enabled} aria-describedby={description}
            onChange={event => store.setEnabled(scopeKey, event.currentTarget.checked)} />명령 기록 사용</label>
        </div>
        <div id={description}>
          {entries.length ? <p>{enabled ? "기록 중" : "기록 일시 중지"} · 이 창에서만 최근 100개까지 보관합니다.</p>
            : <div className="terminal-history-explainer" role="status">
              <strong>{enabled ? "다음 명령부터 기록합니다" : "명령 기록이 꺼져 있습니다"}</strong>
              <p>표준 프롬프트에서 Enter를 누르면 화면에 보이는 명령을 이 창의 메모리에만 보관합니다. 최근 100개까지 검색하고 다시 입력할 수 있습니다.</p>
            </div>}
          <p className="terminal-history-privacy"><ShieldAlert size={14} aria-hidden />민감한 명령은 가리지만 일부 암호나 토큰은 남을 수 있습니다.</p>
        </div>
      </div>
      {entries.length > 0 && <div className="terminal-history-tools">
        <label><Search size={14} aria-hidden />
          <input ref={search} type="search" aria-label="명령 검색" placeholder="명령 검색" autoComplete="off" spellCheck={false}
            value={query} onChange={event => { setQuery(event.currentTarget.value); select(null); }} />
        </label>
        <select aria-label="기록 필터" value={filter} onChange={event => {
          setFilter(event.currentTarget.value as Filter);
          select(null);
        }}>
          <option value="all">전체 기록</option>
          <option value="session">현재 세션</option>
          <option value="reusable">입력 가능</option>
          <option value="masked">가려진 명령</option>
        </select>
        <button type="button" className="secondary small" onClick={() => setConfirmClear(true)}>
          기록 비우기
        </button>
      </div>}
      {matches.length ? <ul className="terminal-history-list" aria-label="명령 기록 목록">
        {matches.map(entry => <li key={entry.id}>
          <button type="button" className="terminal-history-entry" aria-pressed={entry.id === selected.id}
            aria-label={entry.command ?? "가려진 명령"} onClick={() => select(entry.id)}>
            <time dateTime={new Date(entry.time).toISOString()} title={new Date(entry.time).toLocaleString("ko-KR")}>
              {time.format(entry.time)}
            </time>
            <span>{entry.session === session ? "현재 세션" : "다른 세션"}</span>
            {entry.command === null ? <span className="terminal-history-masked"><EyeOff size={14} aria-hidden />가려진 명령</span>
              : <code>{entry.command}</code>}
          </button>
          <button type="button" className="icon-button" aria-label="기록 삭제" title="기록 삭제" onClick={() => {
            store.remove(scopeKey, entry.id);
            if (selected.id === entry.id) select(null);
          }}><Trash2 size={14} aria-hidden /></button>
        </li>)}
      </ul> : entries.length > 0 && <p className="terminal-history-empty" role="status">조건에 맞는 명령이 없습니다.</p>}
    </div>
    {entries.length > 0 && <div className="terminal-history-footer">
      <div className="terminal-history-target">
        <div><span>입력 대상</span><strong title={target}>{target}</strong>
          {production && <span className="environment prod">PROD</span>}
        </div>
        {failed || !available ? <p role="alert" className="form-error">입력할 수 없습니다. 터미널과 셸 상태를 확인하세요.</p>
          : selected?.command === null ? <p>가려진 명령은 다시 입력할 수 없습니다.</p>
          : <p>{production && <strong>운영 환경입니다. </strong>}빈 프롬프트에 입력한 뒤 Enter로 실행하세요.</p>}
      </div>
      <button type="button" className="primary" disabled={!available || !selected?.command} onClick={insert}>
        <ArrowRightToLine size={14} aria-hidden />터미널에 입력
      </button>
    </div>}
    {confirmClear && <Dialog title="기록 비우기" className="terminal-history-confirm" role="alertdialog"
      busy={false} initialFocus={cancel} describedBy={warning} onClose={() => setConfirmClear(false)}>
      <p id={warning}><strong>{scopeLabel}</strong>의 명령 기록 {entries.length}개를 모두 지울까요?{" "}
        검색이나 필터로 숨긴 기록도 함께 지우며 복구할 수 없습니다.</p>
      <div className="terminal-history-footer">
        <button type="button" className="secondary" onClick={() => setConfirmClear(false)} ref={cancel}>취소</button>
        <button type="button" className="danger" onClick={clear}>비우기</button>
      </div>
    </Dialog>}
  </Dialog>;
}
