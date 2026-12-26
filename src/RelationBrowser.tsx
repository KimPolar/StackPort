import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { createPortal } from "react-dom";
import { invoke } from "@tauri-apps/api/core";
import { ArrowRight, ArrowUpLeft, ChevronLeft, ChevronRight, GitFork, Network, RefreshCw, Search, Square, Table2, X } from "lucide-react";
import { Dialog } from "./Dialog";
import { GridFindButton, SearchableGrid, useGridFind } from "./GridFindBar";
import { createSearchRequest } from "./databaseSearchRequest";
import { directionName, pageSize, resolveLink, sameTarget, sourceArgs, tableName, tabLimit, targetSource,
  type Link, type Origin, type RelatedPage, type Relation, type RelationTab } from "./relationNavigation";
import "./relationBrowser.css";

export function RelationButton({ number, read, disabled }: {
  number: number; read: () => Omit<Origin, "number">; disabled?: boolean;
}) {
  const [origin, setOrigin] = useState<Origin>();
  const button = useRef<HTMLButtonElement>(null);
  function close() {
    setOrigin(undefined);
    requestAnimationFrame(() => button.current?.focus({ preventScroll: true }));
  }
  return <>
    <button type="button" className="icon-button relation-trigger" ref={button} disabled={disabled}
      title="부모·자식 행 탐색" aria-label={number + "행 참조 탐색"} aria-haspopup="dialog"
      onClick={() => setOrigin({ ...read(), number })}><Network size={15} aria-hidden /></button>
    {origin && createPortal(<RelationBrowser root={origin} close={close} />, document.body)}
  </>;
}

function RelationBrowser({ root, close }: { root: Origin; close: () => void }) {
  const [origin, setOrigin] = useState(root);
  const [tabs, setTabs] = useState<RelationTab[]>([]);
  const [active, setActive] = useState(0);
  const [notice, setNotice] = useState("");
  const index = useRef(0);
  const strip = useRef<HTMLDivElement>(null);
  const prefix = useId();
  const activePanel = prefix + "-panel";
  const order = [0, ...tabs.map(tab => tab.key)];
  useLayoutEffect(() => {
    const selected = strip.current?.querySelector<HTMLButtonElement>('[aria-selected="true"]');
    const group = selected?.parentElement;
    if (!selected || !group || !strip.current) return;
    selected.focus({ preventScroll: true });
    // Keep the close button within reach when a wide dialog becomes narrow.
    const reveal = () => group.scrollIntoView({ block: "nearest", inline: "nearest" });
    reveal();
    const resize = new ResizeObserver(reveal);
    resize.observe(strip.current);
    resize.observe(group);
    return () => resize.disconnect();
  }, [active]);

  function follow(row: Origin) {
    setNotice("");
    setOrigin(row);
    setActive(0);
  }
  function open(link: Link) {
    const existing = tabs.find(tab => sameTarget(tab, link));
    if (existing) { setActive(existing.key); return; }
    if (tabs.length >= tabLimit) {
      setNotice("참조 탭을 " + tabLimit + "개 열었습니다. 탭 하나를 닫고 다시 시도하세요.");
      return;
    }
    const key = ++index.current;
    setTabs([...tabs, { ...link, key }]);
    setActive(key);
  }
  function remove(key: number) {
    setNotice("");
    setTabs(tabs.filter(tab => tab.key !== key));
    if (active === key) setActive(order[order.indexOf(key) - 1]);
    else strip.current?.querySelector<HTMLButtonElement>('[aria-selected="true"]')?.focus();
  }
  function navigate(event: KeyboardEvent) {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const i = order.indexOf(active);
    if (event.key === "Home") setActive(0);
    else if (event.key === "End") setActive(order[order.length - 1]);
    else if (event.key === "ArrowLeft") setActive(order[(i + order.length - 1) % order.length]);
    else if (event.key === "ArrowRight") setActive(order[(i + 1) % order.length]);
    else if (event.key === "Delete" && active) remove(active);
    else return;
    event.preventDefault();
    event.stopPropagation();
  }
  function tabButton(key: number, name: string, detail?: string) {
    return <button type="button" role="tab" id={prefix + key} aria-selected={active === key}
      aria-controls={active === key ? activePanel : undefined} aria-label={name} title={detail ?? name}
      tabIndex={active === key ? 0 : -1} onClick={() => setActive(key)} onKeyDown={navigate}>
      {key ? <Table2 size={14} aria-hidden /> : <Network size={15} aria-hidden />}
      <span>{name}</span>
    </button>;
  }
  return <Dialog title="참조 탐색" className="relation-browser" onClose={close} busy={false} interceptEscape>
    <div className="relation-body" onKeyDown={e => e.stopPropagation()}>
      <div className="relation-tabs" role="tablist" aria-label="참조 탭" ref={strip}>
        <div>{tabButton(0, "관계 목록")}</div>
        {tabs.map(tab => {
          const table = tableName(tab.relation);
          const duplicate = tabs.some(other => other !== tab && tableName(other.relation) === table);
          const name = duplicate ? "#" + tab.key + " " + table : table;
          const detail = tableName(tab.source) + " " + tab.number + "행 · " + tab.relation.columns.join(", ")
            + " → " + table + " · " + tab.relation.target_columns.join(", ");
          return <div key={tab.key}>
            {tabButton(tab.key, name, detail)}
            <button type="button" className="icon-button" title="탭 닫기" aria-label={name + " 탭 닫기"}
              onClick={() => remove(tab.key)}><X size={13} aria-hidden /></button>
          </div>;
        })}
      </div>
      <div className="relation-panel" role="tabpanel" id={activePanel} aria-labelledby={prefix + active}>
        {active === 0 && <RelationList origin={origin} back={root !== origin ? () => follow(root) : undefined}
          open={open} notice={notice} />}
        {tabs.map(tab => <ResultTab key={tab.key} tab={tab} visible={tab.key === active} follow={follow} />)}
      </div>
    </div>
  </Dialog>;
}

function RelationList({ origin, open, back, notice }: {
  origin: Origin; open: (link: Link) => void; back?: () => void; notice: string;
}) {
  const [state, setState] = useState<{ origin: Origin; list?: Relation[]; error?: string }>();
  const [reload, setReload] = useState(0);
  const [filter, setFilter] = useState("");
  const data = state?.origin === origin ? state : undefined;
  useEffect(() => {
    let live = true;
    const { source } = origin;
    const args = { id: source.id, ...sourceArgs(source) };
    invoke<Relation[]>(source.engine + "_relations", args).then(
      list => { if (live) setState({ origin, list }); },
      reason => { if (live) setState({ origin, error: String(reason) }); },
    );
    return () => { live = false; };
  }, [origin, reload]);
  const query = filter.toLowerCase().trim();
  const counts = new Map<string, number>();
  for (const item of data?.list ?? []) {
    const key = item.direction + tableName(item);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const matches = data?.list?.filter(item => [tableName(item), ...item.columns, ...item.target_columns]
    .some(name => name.toLowerCase().includes(query))) ?? [];
  return <>
    <div className="relation-toolbar">
      <div className="relation-location"><Table2 size={15} aria-hidden />
        <strong>{tableName(origin.source)}</strong><span>{origin.number}행</span>
      </div>
      {back && <button type="button" className="secondary small" onClick={() => { setFilter(""); back(); }}>
        <ArrowUpLeft size={14} aria-hidden /> 원본 행</button>}
      {!!data?.list?.length && data.list.length > 4 && <label className="relation-filter">
        <Search size={14} aria-hidden /><input type="search" aria-label="관계 필터" placeholder="테이블 또는 열 찾기"
          value={filter} onChange={event => setFilter(event.target.value)} /></label>}
      <button type="button" className="icon-button" disabled={!data} aria-label="관계 목록 새로 고침" title="관계 목록 새로 고침"
        onClick={() => { setState(undefined); setFilter(""); setReload(v => v + 1); }}><RefreshCw size={15} aria-hidden /></button>
    </div>
    {notice && <p className="relation-note" role="alert">{notice}</p>}
    {!data ? <p className="relation-note" role="status">참조 관계를 확인하는 중…</p>
      : data.error ? <p className="relation-note" role="alert">{data.error}</p>
      : !matches.length ? <p className="relation-note" role="status">
        {query ? "일치하는 테이블이나 열이 없습니다." : "이 표에서 조회할 수 있는 외래 키 관계가 없습니다."}</p>
      : <div className="relation-list">
        {(["parent", "child"] as const).map(direction => {
          const group = matches.filter(item => item.direction === direction);
          const name = directionName(direction);
          if (!group.length) return null;
          return <section key={direction} aria-label={name + " 테이블"}>
            <h3>{name} 테이블 <span>{group.length}</span></h3>
            {group.map(item => {
              const { link, reason } = resolveLink(origin, item);
              const target = tableName(item);
              const label = (counts.get(direction + target) ?? 0) > 1
                ? target + " · " + item.columns.join(", ") + " → " + item.target_columns.join(", ") : target;
              return <button type="button" key={JSON.stringify([item.schema, item.table, item.id])}
                className="relation-choice" aria-label={name + " " + label + " 열기"}
                disabled={!link} onClick={() => link && open(link)}>
                <GitFork size={16} aria-hidden />
                <span><strong>{target}</strong>
                  <span className="relation-pairs">{item.columns.map((column, i) =>
                    <span key={column}>{column}<ArrowRight size={12} aria-hidden />{item.target_columns[i]}</span>)}</span>
                  {reason && <small>{reason}</small>}
                </span>
                {link && <ChevronRight size={16} aria-hidden />}
              </button>;
            })}
          </section>;
        })}
      </div>}
  </>;
}

function ResultTab({ tab, visible, follow }: { tab: RelationTab; visible: boolean; follow: (row: Origin) => void }) {
  const { source, relation, values, number } = tab;
  const target = tableName(relation);
  const [page, setPage] = useState(0);
  const [data, setData] = useState<RelatedPage>();
  const [status, setStatus] = useState<"loading" | "stopping" | "stopped" | "ready">("loading");
  const [error, setError] = useState("");
  const task = useRef<ReturnType<typeof createSearchRequest> | null>(null);
  const busy = status === "loading" || status === "stopping";
  const find = useGridFind();
  async function load(next: number) {
    if (task.current) return;
    setPage(next);
    setStatus("loading");
    setData(undefined);
    setError("");
    const request = createSearchRequest(source.engine, source.id);
    task.current = request;
    try {
      const result = await request.run<RelatedPage>(source.engine + "_related_page",
        { ...sourceArgs(source), input: { relation, values, page: next } });
      if (task.current === request) {
        setData(result ?? undefined);
        setStatus(result ? "ready" : "stopped");
      }
    } catch (cause) {
      if (task.current === request) { setError(String(cause)); setStatus("ready"); }
    } finally {
      if (task.current === request) task.current = null;
    }
  }
  useEffect(() => {
    let live = true;
    queueMicrotask(() => { if (live) void load(0); });
    return () => { live = false; task.current?.cancel(); task.current = null; };
  }, []);
  if (!visible) return null;
  const offset = page * pageSize;
  return <>
    <div className="relation-toolbar">
      <div className="relation-location">
        <span>{tableName(source)} · {number}행</span>
        <span className="relation-destination"><ArrowRight size={14} aria-hidden />
          <strong>{target}</strong>{directionName(relation.direction)}</span>
      </div>
      {!!data?.rows.length && <GridFindButton find={find} />}
      {busy ? <button type="button" className="secondary small" disabled={status === "stopping"}
        onClick={() => { task.current?.cancel(); setStatus("stopping"); }}><Square size={12} aria-hidden /> 중단</button> :
        <button type="button" className="icon-button" aria-label="새로 고침" title="새로 고침" onClick={() => void load(page)}>
          <RefreshCw size={15} aria-hidden /></button>}
    </div>
    <div className="relation-condition">{relation.target_columns.map((name, i) => <span key={name}>
      <strong>{name}</strong> = <code>{values[i].value || "(빈 문자열)"}</code></span>)}</div>
    {error ? <p className="relation-note" role="alert">{error}</p> : !data ? <p className="relation-note" role="status">
      {status === "stopped" ? "조회를 중단했습니다." : status === "stopping" ? "중단하는 중…" : "관련 행을 읽는 중…"}</p> :
      data.rows.length === 0 ? <p className="relation-note" role="status">일치하는 관련 행이 없습니다.</p> :
      <SearchableGrid find={find} snapshot={data} className="relation-grid" label={target + " 관련 행 스크롤"}
        columns={data.columns} offset={offset} count={data.rows.length} leading={1}
        read={(r, c) => data.rows[r][c].kind === "null" ? null : data.rows[r][c].display}>
        <table aria-label={target + " 관련 행"}>
          <thead><tr><th scope="col">행</th>{data.columns.map(name => <th key={name} scope="col">{name}</th>)}</tr></thead>
          <tbody>{data.rows.map((cells, i) => {
            const row = offset + i + 1;
            return <tr key={i}><td><button type="button" className="relation-hop" aria-label={row + "행 참조 탐색"}
              title="이 행에서 참조 탐색" onClick={() => follow({ number: row, source: targetSource(tab), columns: data.columns, cells })}>
              {row}<Network size={14} aria-hidden /></button></td>
              {cells.map((cell, index) => <td key={index}>
                {cell.kind === "null" ? <span className="cell-null">NULL</span> :
                  cell.display === "" ? <span className="cell-null">(빈 값)</span> :
                  <span>{cell.display}{cell.truncated && "…"}{cell.lossy_text && " (일부 변환)"}</span>}
              </td>)}</tr>;
          })}</tbody>
        </table>
      </SearchableGrid>}
    <footer className="relation-paging">
      <span>{data?.rows.length ? `${offset + 1}–${offset + data.rows.length}행 · ${data.columns.length}열` : "읽기 전용"}
        {data?.more_columns && " · 일부 열만 표시"}</span>
      <div><button type="button" className="icon-button" aria-label="이전 관련 행 페이지" disabled={busy || !page}
        onClick={() => void load(page - 1)}><ChevronLeft size={16} aria-hidden /></button>
        <span>{page + 1}페이지</span>
        <button type="button" className="icon-button" aria-label="다음 관련 행 페이지" disabled={busy || !data?.has_next}
          onClick={() => void load(page + 1)}><ChevronRight size={16} aria-hidden /></button></div>
    </footer>
  </>;
}
