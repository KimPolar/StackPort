import { useEffect, useEffectEvent, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState,
  type KeyboardEvent, type ReactNode, type RefObject } from "react";
import { CaseSensitive, ChevronDown, ChevronUp, ListChecks, Regex, Search, WholeWord, X } from "lucide-react";
import { runGridSearch, type GridHit, type GridSearchResult } from "./gridSearch";
import "./gridFindBar.css";

export function useGridFind() {
  return useRef<(() => void) | null>(null);
}
export type GridFindRef = ReturnType<typeof useGridFind>;

export function GridFindButton({ find, disabled }: { find: GridFindRef; disabled?: boolean }) {
  return <button type="button" className="secondary small grid-find-trigger" onClick={() => find.current?.()}
    disabled={disabled} title="결과 찾기 (Ctrl+F)" aria-label="결과 찾기">
    <Search size={14} aria-hidden /> 찾기
  </button>;
}

type Source = {
  columns: string[];
  count: number;
  read: (row: number, column: number) => string | null;
  selected?: ReadonlySet<number>;
  leading?: number;
  offset?: number;
};
type Controls = { focus: () => void; step: (back: boolean) => void };

export function SearchableGrid({ find, label, snapshot, children, className = "table-wrap", ...source }: Source & {
  find: GridFindRef; label: string; snapshot: object; children: ReactNode; className?: string;
}) {
  const grid = useRef<HTMLDivElement>(null);
  const bar = useRef<Controls>(null);
  // Column positions are meaningful only for this result and layout.
  const layout = JSON.stringify(source.columns);
  const scope = useMemo(() => ({}), [snapshot, layout]);
  const [open, setOpen] = useState<object | null>(null);
  useEffect(() => { setOpen(null); }, [scope]);
  function show() {
    if (!source.count || !source.columns.length) return;
    if (bar.current) bar.current.focus();
    else setOpen(scope);
  }
  useImperativeHandle(find, () => show);
  function close() {
    setOpen(null);
    grid.current?.focus({ preventScroll: true });
  }
  function keyDown(event: KeyboardEvent) {
    if (event.nativeEvent.isComposing || event.defaultPrevented || event.altKey) return;
    if ((event.ctrlKey || event.metaKey) && !event.shiftKey && event.key.toLowerCase() === "f") show();
    else if (event.ctrlKey || event.metaKey || !bar.current) return;
    else if (event.key === "Escape") close();
    else if (event.key === "F3") bar.current.step(event.shiftKey);
    else return;
    event.preventDefault();
    event.stopPropagation();
  }
  return <>
    {open === scope && <GridFindBar {...source} controls={bar} grid={grid} close={close} keyDown={keyDown} />}
    <div ref={grid} className={className} tabIndex={0} role="region" aria-label={label} onKeyDown={keyDown}>
      {children}
    </div>
  </>;
}

function GridFindBar({ grid, controls, close, keyDown, columns, count, read, selected, leading = 0, offset = 0 }: Source & {
  grid: RefObject<HTMLDivElement | null>; controls: RefObject<Controls | null>;
  close: () => void; keyDown: (event: KeyboardEvent) => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  const [column, setColumn] = useState("all");
  const [onlySelected, setOnlySelected] = useState(false);
  const [caseSensitive, setCase] = useState(false);
  const [whole, setWhole] = useState(false);
  const [regex, setRegex] = useState(false);
  const selection = onlySelected ? selected : undefined;
  const request = useMemo(() => ({ query, caseSensitive, regex, whole, column, selection }),
    [query, caseSensitive, regex, whole, column, selection]);
  const [result, setResult] = useState<{ request: typeof request; data: GridSearchResult }>();
  const [index, setIndex] = useState(0);
  const data = result?.request === request ? result.data : undefined;
  const hits = data?.hits;
  const active = hits?.[index];
  const total = hits?.length ?? 0;

  function focus() {
    input.current?.focus();
    input.current?.select();
  }
  function step(back: boolean) {
    if (total) setIndex(current => (current + (back ? -1 : 1) + total) % total);
  }
  useImperativeHandle(controls, () => ({ focus, step }));
  useEffect(focus, []);

  // Read only displayed columns, without copying cell text into DOM attributes.
  const scan = useEffectEvent(async (signal: AbortSignal) => {
    const rows = Array.from({ length: count }, (_, row) =>
      selection && !selection.has(row) ? [] : columns.map((_, position) =>
        column === "all" || Number(column) === position ? read(row, position) : null));
    const data = await runGridSearch(rows, request, signal);
    if (signal.aborted) return;
    setIndex(0);
    setResult({ request, data });
  });
  useEffect(() => {
    if (!query) return;
    const controller = new AbortController();
    const delay = window.setTimeout(() => void scan(controller.signal), regex ? 180 : 70);
    return () => { window.clearTimeout(delay); controller.abort(); };
  }, [request]);

  // Keep the original table mounted while typing and stepping through results.
  useLayoutEffect(() => {
    const rows = grid.current?.querySelector("tbody")?.rows;
    if (!hits || !rows) return;
    const marked = hits.map(hit => cellAt(rows, hit, leading));
    for (const cell of marked) if (cell) cell.dataset.gridMatch = "other";
    return () => { for (const cell of marked) if (cell) delete cell.dataset.gridMatch; };
  }, [hits, grid, leading]);
  useLayoutEffect(() => {
    const table = grid.current?.querySelector("table");
    const rows = table?.tBodies[0]?.rows;
    if (!active || !rows || !grid.current) return;
    const cell = cellAt(rows, active, leading);
    if (!cell) return;
    cell.dataset.gridMatch = "current";
    revealCell(grid.current, cell);
    return () => { if (cell.dataset.gridMatch) cell.dataset.gridMatch = "other"; };
  }, [active, grid, leading]);

  const message = !query ? "현재 페이지" : !data ? "찾는 중…" : data.error ? "" :
    active ? `${index + 1} / ${total} · ${active.row + offset + 1}행 ${active.column + 1}열` : "일치 없음";
  return <div role="search" aria-label="결과 찾기" className="grid-find" onKeyDown={keyDown}>
    <div className="grid-find-field">
      <Search size={15} aria-hidden />
      <input ref={input} aria-label="찾을 값" autoComplete="off" spellCheck={false}
        placeholder="현재 페이지에서 찾기" value={query} onChange={event => setQuery(event.target.value)}
        onKeyDown={event => {
          if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
          event.preventDefault();
          event.stopPropagation();
          step(event.shiftKey);
        }} />
      <button type="button" aria-label="대소문자 구분" title="대소문자 구분" aria-pressed={caseSensitive}
        onClick={() => setCase(!caseSensitive)}><CaseSensitive size={17} aria-hidden /></button>
      <button type="button" aria-label="셀 전체 일치" title="셀 전체 일치" aria-pressed={whole}
        onClick={() => setWhole(!whole)}><WholeWord size={16} aria-hidden /></button>
      <button type="button" aria-label="정규식" title="정규식" aria-pressed={regex}
        onClick={() => setRegex(!regex)}><Regex size={15} aria-hidden /></button>
    </div>
    <select aria-label="찾을 열" value={column} onChange={event => setColumn(event.target.value)}>
      <option value="all">모든 열</option>
      {columns.map((name, i) => <option key={i} value={i}>{i + 1} · {name || "이름 없음"}</option>)}
    </select>
    {selected && <button type="button" aria-label="선택한 행만" className="grid-find-selected"
      title="선택한 행만" disabled={!selected.size && !onlySelected} aria-pressed={onlySelected}
      onClick={() => setOnlySelected(!onlySelected)}><ListChecks size={15} aria-hidden /> 선택 행</button>}
    <div className="grid-find-steps">
      <span role="status">{message}</span>
      <button type="button" aria-label="이전 일치" title="이전 일치 (Shift+F3)" disabled={!total}
        onClick={() => step(true)}><ChevronUp size={16} aria-hidden /></button>
      <button type="button" aria-label="다음 일치" title="다음 일치 (F3)" disabled={!total}
        onClick={() => step(false)}><ChevronDown size={16} aria-hidden /></button>
      <button type="button" aria-label="찾기 닫기" title="찾기 닫기 (Esc)" onClick={close}><X size={16} aria-hidden /></button>
    </div>
    {data?.error && <span role="alert">{data.error}</span>}
  </div>;
}

function cellAt(rows: HTMLCollectionOf<HTMLTableRowElement>, hit: GridHit, leading: number) {
  return rows[hit.row]?.cells[hit.column + leading];
}

function revealCell(grid: HTMLElement, cell: HTMLTableCellElement) {
  const viewport = grid.getBoundingClientRect();
  const rect = cell.getBoundingClientRect();
  const head = grid.querySelector("thead")?.getBoundingClientRect().height ?? 0;
  if (rect.top < viewport.top + head || rect.bottom > viewport.top + grid.clientHeight) {
    grid.scrollTop += rect.top - viewport.top - head - Math.max(0, (grid.clientHeight - head - rect.height) / 2);
  }
  if (cell.classList.contains("grid-sticky-column")) return;
  const pinned = grid.querySelectorAll<HTMLElement>("thead :is(.grid-sticky-column, .grid-row-select)");
  const left = pinned.length ? pinned[pinned.length - 1].getBoundingClientRect().right : viewport.left;
  const right = viewport.left + grid.clientWidth;
  if (rect.left < left || rect.right > right) {
    grid.scrollLeft += rect.left - left - Math.max(0, (right - left - rect.width) / 2);
  }
}
