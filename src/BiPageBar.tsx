import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { ArrowLeft, ArrowRight, ChevronLeft, ChevronRight, Copy, Ellipsis, Pause, Play, Plus, Trash2 } from "lucide-react";
import { Dialog } from "./Dialog";
import { WindowFullscreen } from "./WindowFullscreen";
import { maxPageCharts, maxPages } from "./biLayout";
import { nextPage, pageNameError, suggestPage, type PageChange, type Sheet } from "./biPages";
import "./biPages.css";

type Pages = { sheets: Sheet[]; index: number };
export type PageEdit = Exclude<PageChange, { kind: "add" | "duplicate" | "transfer" }> | { kind: "add"; name: string } | { kind: "duplicate" };

export function BiPageDialog({ sheets, index, adding, edit, close }: Pages & {
  adding: boolean; edit: (action: PageEdit) => void; close: () => void;
}) {
  const page = sheets[index];
  const [name, setName] = useState(() => adding ? suggestPage(sheets) : page.name);
  const [confirm, setConfirm] = useState(false);
  const field = useRef<HTMLInputElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const error = pageNameError(sheets, name, adding ? undefined : index);
  const unchanged = !adding && name.trim() === page.name;
  useEffect(() => {
    if (confirm) cancel.current?.focus();
    else field.current?.select();
  }, [confirm]);
  return <Dialog title={adding ? "페이지 추가" : "페이지 관리"} className="bi-page-dialog"
    initialFocus={field} busy={false} onClose={close}>
    {confirm ? <section className="bi-page-delete">
      <p>‘{page.name}’ 페이지와 차트 {page.charts.length}개를 삭제할까요?</p>
      <p className="form-note">공통 필터와 계산 필드는 유지됩니다.</p>
      <div className="dialog-actions">
        <button type="button" ref={cancel} className="secondary small" onClick={() => setConfirm(false)}>취소</button>
        <button type="button" className="danger small" onClick={() => edit({ kind: "delete" })}>삭제 확인</button>
      </div>
    </section> : <form onSubmit={event => {
      event.preventDefault();
      if (!error && !unchanged) edit({ kind: adding ? "add" : "rename", name: name.trim() });
    }}>
      <label className="field">페이지 이름
        <input type="text" value={name} ref={field} autoComplete="off" maxLength={40} aria-invalid={!!error}
          onChange={event => setName(event.target.value)} />
      </label>
      {error && <p className="form-error" role="alert">{error}</p>}
      {adding ? <p className="form-note">새 페이지에 기본 차트 1개를 추가합니다. 모든 페이지에 같은 필터와 계산 필드를 사용합니다.</p> :
        <div className="bi-page-order">
          <span>순서 {index + 1} / {sheets.length} · 차트 {page.charts.length}개</span>
          <button type="button" className="icon-button" aria-label="앞으로 이동" title="앞으로 이동" disabled={!index || !unchanged}
            onClick={() => edit({ kind: "reorder", to: index - 1 })}><ArrowLeft size={15} /></button>
          <button type="button" className="icon-button" aria-label="뒤로 이동" title="뒤로 이동" disabled={index === sheets.length - 1 || !unchanged}
            onClick={() => edit({ kind: "reorder", to: index + 1 })}><ArrowRight size={15} /></button>
          <button type="button" className="secondary small" disabled={!unchanged || sheets.length >= maxPages}
            onClick={() => edit({ kind: "duplicate" })}><Copy size={14} aria-hidden />페이지 복제</button>
        </div>}
      <div className="dialog-actions">
        {!adding && <button type="button" className="bi-link" disabled={sheets.length === 1 || !unchanged}
          onClick={() => setConfirm(true)}><Trash2 size={14} aria-hidden />페이지 삭제</button>}
        <button type="button" className="secondary small" onClick={close}>취소</button>
        <button type="submit" className="primary small" disabled={!!error || unchanged}>{adding ? "추가" : "이름 변경"}</button>
      </div>
    </form>}
  </Dialog>;
}

function Playback({ index, count, select, hold }: {
  index: number; count: number; select: (index: number) => void; hold: boolean;
}) {
  const [seconds, setSeconds] = useState(10);
  const [playing, setPlaying] = useState(false);
  const advance = useEffectEvent(() => select(nextPage(index, count, 1)));
  useEffect(() => {
    if (!playing || hold) return;
    let timer: number | undefined;
    function schedule() {
      window.clearTimeout(timer);
      if (!document.hidden) timer = window.setTimeout(() => advance(), seconds * 1000);
    }
    schedule();
    document.addEventListener("visibilitychange", schedule);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", schedule);
    };
  }, [playing, seconds, index, hold]);
  return <div className="bi-playback" role="group" aria-label="발표 제어">
    <button className="icon-button" type="button" aria-label="이전 페이지" title="이전 페이지 (Page Up)"
      onClick={() => select(nextPage(index, count, -1))}><ChevronLeft size={16} /></button>
    <span aria-live={playing ? "off" : "polite"}>{index + 1} / {count}</span>
    <button className="icon-button" type="button" aria-label="다음 페이지" title="다음 페이지 (Page Down)"
      onClick={() => select(nextPage(index, count, 1))}><ChevronRight size={16} /></button>
    <select aria-label="페이지 전환 간격" value={seconds} onChange={event => setSeconds(Number(event.target.value))}>
      {[5, 10, 30, 60].map(n => <option key={n} value={n}>{n === 60 ? "1분" : n + "초"}</option>)}
    </select>
    <button className="secondary small" type="button" aria-pressed={playing} aria-label={playing ? "자동 전환 정지" : "자동 전환 시작"}
      onClick={() => setPlaying(!playing)}>
      {playing ? <Pause size={14} aria-hidden /> : <Play size={14} aria-hidden />}
      {playing ? (hold ? "대기 중" : "정지") : "자동 전환"}
    </button>
  </div>;
}

export function BiPageBar({ sheets, index, expanded, hold, panelId, drag, select, manage, transfer }: Pages & {
  expanded: boolean; hold: boolean; panelId: string; drag: RefObject<number | null>; select: (index: number) => void;
  manage: (adding: boolean) => void; transfer: (id: number, to: number) => void;
}) {
  const list = useRef<HTMLDivElement>(null);
  const [fullscreenError, setFullscreenError] = useState("");
  const [target, setTarget] = useState<number | null>(null);
  useLayoutEffect(() => {
    const strip = list.current;
    const tab = strip?.children[index] as HTMLElement | undefined;
    if (!tab || !strip) return;
    if (strip.contains(document.activeElement)) tab.focus({ preventScroll: true });
    const delta = tab.getBoundingClientRect().left - strip.getBoundingClientRect().left;
    if (delta < 0 || delta + tab.offsetWidth > strip.clientWidth) strip.scrollLeft += delta - (strip.clientWidth - tab.offsetWidth) / 2;
  }, [index, sheets, expanded]);
  return <>
    <div className="bi-pages">
      <div className="bi-page-tabs" role="tablist" aria-label="대시보드 페이지" ref={list}>
        {sheets.map(({ name, charts }, i) => {
          const active = i === index;
          const acceptsDrop = !active && sheets[index].charts.length > 1 && charts.length < maxPageCharts;
          return <button type="button" role="tab" key={name} id={panelId + "-" + i}
            aria-selected={active} aria-controls={active ? panelId : undefined} tabIndex={active ? 0 : -1}
            aria-label={name} title={name + " · 차트 " + charts.length + "개"} data-target={target === i}
            onClick={() => select(i)} onKeyDown={event => {
              if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
              const to = event.key === "ArrowLeft" ? nextPage(i, sheets.length, -1)
                : event.key === "ArrowRight" ? nextPage(i, sheets.length, 1)
                : event.key === "Home" ? 0 : event.key === "End" ? sheets.length - 1 : null;
              if (to !== null) { event.preventDefault(); select(to); }
            }}
            onDragOver={event => {
              if (drag.current === null || !acceptsDrop) return;
              event.preventDefault();
              setTarget(i);
            }} onDragLeave={() => setTarget(null)} onDrop={event => {
              setTarget(null);
              if (drag.current === null || !acceptsDrop) return;
              event.preventDefault();
              transfer(drag.current, i);
            }}>
            <span>{name}</span>
          </button>;
        })}
      </div>
      {expanded ? <>
        {sheets.length > 1 && <Playback index={index} count={sheets.length} select={select} hold={hold} />}
        <WindowFullscreen presentation onError={setFullscreenError} />
      </> : <div className="bi-page-tools">
        <button type="button" className="icon-button" aria-label="페이지 추가" disabled={sheets.length >= maxPages}
          title={sheets.length >= maxPages ? "최대 8페이지" : "페이지 추가"} onClick={() => manage(true)}><Plus size={16} /></button>
        <button type="button" className="icon-button" aria-label="페이지 관리" title="페이지 관리" onClick={() => manage(false)}>
          <Ellipsis size={17} /></button>
      </div>}
    </div>
    {expanded && fullscreenError && <div role="alert" className="bi-notice">{fullscreenError}</div>}
  </>;
}
