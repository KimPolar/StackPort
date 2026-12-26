import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Bookmark, BookmarkCheck, ChevronFirst, ChevronLast, ChevronLeft, ChevronRight,
  List, Search, Square, Table2, X } from "lucide-react";
import { Dialog } from "./Dialog";
import { createSearchRequest } from "./databaseSearchRequest";
import type { RecordSource } from "./recordData";
import { BookmarkLimit, readBookmarks, recordBookmarkKey, recordPosition, recordScopeKey, recordStamp, writeBookmark,
  type Bookmark as Mark } from "./recordNavigation";
import "./recordForm.css";

type View = { source: RecordSource; index: number; snapshot: object };

export function RecordFormButton({ source, snapshot, selected, disabled }: {
  source: RecordSource; snapshot: object; selected?: ReadonlySet<number>; disabled?: boolean;
}) {
  const [view, setView] = useState<View>();
  const trigger = useRef<HTMLButtonElement>(null);
  function close() {
    setView(undefined);
    requestAnimationFrame(() => trigger.current?.focus({ preventScroll: true }));
  }
  return <>
    <button ref={trigger} type="button" className="secondary small" aria-haspopup="dialog"
      disabled={disabled} onClick={() => setView({ source, snapshot, index: selected?.size ? Math.min(...selected) : 0 })}>
      <List size={14} aria-hidden /> 행 보기
    </button>
    {view && view.snapshot === snapshot && createPortal(<RecordForm {...view} close={close} />, document.body)}
  </>;
}

function RecordForm({ source, index, close }: View & { close: () => void }) {
  const { scope, page, size, limited } = source;
  const [current, setCurrent] = useState(() => ({ data: source.initial(), page, index }));
  const row = current.page * size + current.index + 1;
  const fields = current.data.rows[current.index];
  const end = !current.data.more ? current.page * size + current.data.rows.length : null;
  const [number, setNumber] = useState(String(row));
  const [filter, setFilter] = useState("");
  const [message, setMessage] = useState("");
  const [storageError, setStorageError] = useState("");
  const [scopeKey, setScopeKey] = useState("");
  const [marks, setMarks] = useState<Mark[]>([]);
  const [replace, setReplace] = useState<Mark>();
  const [busy, setBusy] = useState<"count" | "page" | "save" | "stopping" | null>(null);
  const pending = useRef<ReturnType<typeof createSearchRequest> | null>(null);
  const jump = useRef<HTMLInputElement>(null);
  const marked = marks.find(item => item.row === row);
  const query = filter.trim().toLowerCase();
  const visible = fields.filter(field => field.name.toLowerCase().includes(query));
  const canStop = busy === "count" || (busy === "page" && scope.engine === "sqlite");

  // A disabled navigation button loses focus while a page is being loaded.
  // Keep the next keystroke inside the modal, including at a page boundary.
  useLayoutEffect(() => {
    if (!busy && document.activeElement === document.body) jump.current?.focus({ preventScroll: true });
  }, [busy, row, marks]);

  useEffect(() => {
    let live = true;
    let key = "";
    function refresh() {
      try {
        setMarks(readBookmarks(localStorage).filter(mark => mark.scope === key));
        setScopeKey(key);
        setStorageError("");
      } catch {
        setStorageError("북마크를 읽을 수 없습니다.");
        setScopeKey("");
      }
    }
    function sync(event: StorageEvent) {
      if (key && (!event.key || event.key === recordBookmarkKey)) refresh();
    }
    recordScopeKey(scope).then(hash => {
      if (!live) return;
      key = hash;
      refresh();
    }).catch(() => { if (live) setStorageError("이 환경에서는 북마크를 저장할 수 없습니다."); });
    window.addEventListener("storage", sync);
    return () => {
      live = false;
      pending.current?.cancel();
      pending.current = null;
      window.removeEventListener("storage", sync);
    };
  }, [scope]);

  async function move(target: string | null, mark?: Mark) {
    if (busy || pending.current) return;
    setReplace(undefined);
    setMessage("");
    const task = createSearchRequest(scope.engine, source.id);
    pending.current = task;
    try {
      let input = target ?? "";
      if (target === null) {
        if (end !== null) input = String(end);
        else {
          setBusy("count");
          const count = await task.run<string>(scope.engine + "_record_count", source.countArgs);
          if (pending.current !== task) return;
          if (count === null) { setMessage("행 수 조회를 중단했습니다."); return; }
          if (count === "0") throw new Error("조회할 행이 없습니다. 표를 새로 고치세요.");
          input = count;
        }
      }
      const next = recordPosition(input, size);
      if (limited && next.row > current.data.rows.length)
        throw new Error("이 표는 미리보기에 표시된 행 안에서만 이동할 수 있습니다.");
      let data = current.data;
      if (next.page !== current.page || mark || (target === null && end === null)) {
        setBusy("page");
        // The count and page fetch are separate reads. Never reuse a consumed cancellation ID.
        const fetch = createSearchRequest(scope.engine, source.id);
        pending.current = fetch;
        const result = await source.read(next.page, fetch);
        if (pending.current !== fetch) return;
        if (!result) { setMessage("행 조회를 중단했습니다."); return; }
        data = result;
      }
      if (!data.rows[next.index]) throw new Error("해당 위치에 행이 없습니다. 행 번호나 필터를 확인하세요.");
      if (target === null && (data.more || next.index !== data.rows.length - 1))
        throw new Error("조회하는 동안 행 수가 달라졌습니다. 마지막 행을 다시 확인하세요.");
      if (mark && mark.stamp !== await recordStamp(data.rows[next.index]))
        throw new Error("저장한 행과 현재 위치의 값이 다릅니다. 북마크를 다시 지정하세요.");
      if (!pending.current) return;
      setCurrent({ data, page: next.page, index: next.index });
      setNumber(String(next.row));
    } catch (error) {
      if (pending.current) setMessage(error instanceof Error ? error.message : String(error));
    } finally {
      if (pending.current) setBusy(null);
      pending.current = null;
    }
  }

  async function changeMark(position: number, save: boolean, approved?: Mark) {
    if (busy || !scopeKey) return;
    setMessage("");
    setReplace(undefined);
    setBusy("save");
    try {
      const stamp = save ? await recordStamp(fields) : null;
      setMarks(writeBookmark(localStorage, scopeKey, position, stamp, approved));
      setStorageError("");
    } catch (error) {
      if (error instanceof BookmarkLimit) setReplace(error.oldest);
      else setStorageError("북마크를 저장할 수 없습니다.");
    } finally { setBusy(null); }
  }

  const shortcut = useEffectEvent((e: KeyboardEvent) => {
    const dialog = jump.current?.closest("dialog[open]");
    if (!dialog || e.isComposing || e.shiftKey || e.metaKey || e.defaultPrevented ||
      (e.target !== document.body && !dialog.contains(e.target as Node))) return;
    const action = e.altKey && !e.ctrlKey ? (e.key === "ArrowLeft" ? row - 1 : e.key === "ArrowRight" ? row + 1 : null)
      : e.ctrlKey && !e.altKey ? (e.key === "Home" ? 1 : e.key === "End" ? "last" : null) : null;
    if (action === null) return;
    e.preventDefault();
    e.stopPropagation();
    if (busy) return;
    if (action === "last") void move(null);
    else if (action > 0 && (end === null || action <= end)) void move(String(action));
  });
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => shortcut(event);
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);

  function nav(label: string, key: string, to: string | null, disabled: boolean, Icon: typeof ChevronFirst) {
    return <button type="button" className="icon-button" title={label + " (" + key + ")"} aria-label={label}
      disabled={!!busy || disabled} onClick={() => void move(to)}><Icon size={17} aria-hidden /></button>;
  }

  const saveLabel = marked ? "북마크 해제" : "북마크 추가";
  return <Dialog title="행 보기" className="record-form" onClose={close} busy={false} interceptEscape initialFocus={jump}>
    <div className="record-body" onKeyDown={event => event.stopPropagation()}>
      <div className="record-bar">
        <div className="record-table"><Table2 size={15} aria-hidden />
          <strong title={scope.schema + "." + scope.table}>{scope.schema}.{scope.table}</strong>
        </div>
        <div className="record-controls" role="group" aria-label="행 이동">
          {nav("첫 행", "Ctrl+Home", "1", row === 1, ChevronFirst)}
          {nav("이전 행", "Alt+←", String(row - 1), row === 1, ChevronLeft)}
          <span className="record-position" role="status">{row}행{end !== null && " / " + end + "행"}</span>
          {nav("다음 행", "Alt+→", String(row + 1), row === end, ChevronRight)}
          {nav("마지막 행", "Ctrl+End", null, row === end, ChevronLast)}
        </div>
        <button type="button" className="icon-button record-save" aria-label={saveLabel} aria-pressed={!!marked}
          title={saveLabel} disabled={!scopeKey || !!busy} onClick={() => void changeMark(row, !marked)}>
          {marked ? <BookmarkCheck size={17} /> : <Bookmark size={17} />}
        </button>
      </div>
      <div className="record-content">
        <div className="record-main">
          <label className="record-filter"><Search size={15} aria-hidden />
            <input type="search" placeholder="열 이름으로 찾기" aria-label="열 이름으로 찾기" value={filter}
              onChange={e => setFilter(e.target.value)} />
            <span>{visible.length}열</span>
          </label>
          <dl className="record-fields" key={row} tabIndex={0} aria-label="행 데이터">
            {visible.map(field => <div key={field.name}>
              <dt>{field.name}<small>{field.type}</small></dt>
              <dd>{field.value === null ? <em>NULL</em> : field.value === "" ? <em>빈 문자열</em>
                : <code>{field.value}</code>}
                {field.truncated && <small>일부만 표시</small>}
                {field.lossy && <small>원본과 다를 수 있음</small>}
              </dd>
            </div>)}
            {!visible.length && <dt className="record-empty">일치하는 열이 없습니다.</dt>}
          </dl>
        </div>
        <aside className="record-jump" aria-label="행 바로 가기">
          <form onSubmit={event => { event.preventDefault(); void move(number); }}>
            <label>행 번호<input type="text" inputMode="numeric" aria-label="이동할 행 번호" ref={jump}
              maxLength={16} value={number} onFocus={e => e.target.select()} onChange={e => setNumber(e.target.value)} /></label>
            <button type="submit" className="primary small" disabled={!!busy}>이동</button>
          </form>
          <h3>북마크 <span>{marks.length}</span></h3>
          <div className="record-marks">
            {!marks.length && <p>다시 볼 행에서 북마크 아이콘을 누르세요.</p>}
            {marks.map(item => <div key={item.row} aria-current={item.row === row ? "true" : undefined}>
              <button type="button" disabled={!!busy} aria-label={item.row + "행 북마크로 이동"}
                title={new Date(item.saved).toLocaleString("ko-KR") + " 저장"}
                onClick={() => void move(String(item.row), item)}><Bookmark size={13} aria-hidden />{item.row}행</button>
              <button type="button" disabled={!!busy} className="icon-button" title="북마크 삭제"
                aria-label={item.row + "행 북마크 삭제"} onClick={() => void changeMark(item.row, false)}><X size={13} /></button>
            </div>)}
          </div>
          {storageError && <p role="alert">{storageError}</p>}
        </aside>
      </div>
      <div className="record-foot">
        {busy && busy !== "save" ? <><span role="status">{busy === "count" ? "전체 행 수 확인 중…" : busy === "page" ? "행 조회 중…" : "중단 중…"}</span>
          {canStop && <button type="button" className="secondary small" onClick={() => {
            pending.current?.cancel(); setBusy("stopping");
          }}><Square size={12} aria-hidden /> 중단</button>}</>
          : replace ? <div className="record-replace">
            <span role="alert">북마크 500개를 모두 사용했습니다. 가장 오래된 북마크
              ({replace.scope === scopeKey ? "현재" : "다른"} 조회 · {replace.row}행 · {new Date(replace.saved).toLocaleString("ko-KR")})를
              현재 행으로 교체할까요?</span>
            <button type="button" className="secondary small" onClick={() => setReplace(undefined)}>취소</button>
            <button type="button" className="primary small" onClick={() => void changeMark(row, true, replace)}>북마크 교체</button>
          </div> : message ? <span role="alert">{message}</span> : <>
            <span>읽기 전용{current.data.partial && " · 일부 열만 표시"}{scope.clauses.filters.length > 0 && " · 필터 적용"}</span>
            {limited ? <span>미리보기 범위 내에서 이동합니다.</span> :
              source.unstable ? <span>조회할 때 행 순서가 바뀔 수 있습니다.</span> : <span>현재 필터와 정렬 기준</span>}
          </>}
      </div>
    </div>
  </Dialog>;
}
