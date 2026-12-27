import { useContext, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Activity, Calculator, Clock3, Database, Download, Filter, FolderOpen, GripVertical, Maximize2, Minimize2, Plus, RefreshCw, Save,
  SlidersHorizontal, Square, TableProperties, X } from "lucide-react";
import { Dialog } from "./Dialog";
import { ColorSchemeContext } from "./appearance";
import { chartReport, exportChart, ReportPlot, type ExportChart } from "./BiReport";
import { BiLibrary } from "./BiLibrary";
import { BiSave } from "./BiSave";
import { BiFieldEditor } from "./BiFieldEditor";
import { BiFilterEditor } from "./BiFilterEditor";
import { calculateFields } from "./biCalculate";
import { changesFilter, fieldUsage, removeField, type CalculatedField } from "./biFields";
import { BiProjectContext, type SavedDashboard } from "./biStorage";
import { maxPageCharts, restoreLayout } from "./biLayout";
import { changePage, nextPage, pageSettings, splitPages, type PageChange, type Sheet } from "./biPages";
import { BiPageBar, BiPageDialog, type PageEdit } from "./BiPageBar";
import { BiDiagnostics, BiInspector, scopes, type ChartSpec, type Report } from "./BiInspector";
import { BiExport, type BiExportRequest } from "./BiExport";
import { columnName, filterIndices, filterKey, inferGrouping, type BiSnapshot, type BiSource, type FilterControl, type Parameter } from "./biData";
import { chartFilter } from "./biAnalysis";
import { selectPoint, type ChartSelection } from "./biSelection";
import { useBiDataset } from "./useBiDataset";
import { BiRefreshDialog } from "./BiRefreshDialog";
import { BiChartTips } from "./BiChartTips";
import type { Reading } from "./biRefresh";
import "./biDashboard.css";

const colors = ["#157b69", "#486cc6", "#a56125", "#8057b3", "#358197", "#a4516c"];
const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
const time = new Intl.DateTimeFormat("ko-KR", { dateStyle: "short", timeStyle: "medium" });
const number = (n: number) => n.toLocaleString("ko-KR");
function createChart(id: number, data: BiSnapshot): ChartSpec {
  const grouping = inferGrouping(data, id % 2 === 0);
  return { ...grouping, id, title: "", color: colors[(id - 1) % colors.length], labels: true, unit: "",
    kind: id % 2 === 0 ? "horizontal" : "bar" };
}

type DatasetState = ReturnType<typeof useBiDataset>;

function SourceBar({ source, state, data, inspect }: {
  source: BiSource; state: DatasetState; data: BiSnapshot; inspect: () => void;
}) {
  const { choosePage, busy, refresh, interval, setInterval, cancel, duration } = state;
  const full = data.scope === "dataset";
  return <div className="bi-source">
    <div>
      <strong title={source.title}>{source.title}</strong>
      <span>{scopes[data.scope]} · {number(data.rows.length)}행</span>
      <span>{full ? "조회" : "복사"} {time.format(data.captured)} · {zone}</span>
      {(source.sqlite || source.linked) && <button type="button" className="bi-link bi-health" onClick={inspect}
        aria-label="조회 진단" aria-haspopup="dialog" disabled={busy} data-slow={full && duration >= 2000}
        title="조회 시간, 실행 통계와 최근 갱신 기록 확인">
        <Activity size={14} aria-hidden />조회 진단{full && " · " + number(duration) + " ms"}
      </button>}
    </div>
    <div className="bi-actions" role="group" aria-label="분석 데이터 범위">
      {!source.linked && <button type="button" className="secondary small" aria-pressed={data.scope === "page"} disabled={busy}
        title="결과 표에서 열었던 페이지의 행만 분석합니다."
        onClick={() => choosePage(false)}>현재 페이지</button>}
      {!!source.selected?.size && <button type="button" className="secondary small" aria-pressed={data.scope === "selected"} disabled={busy}
        onClick={() => choosePage(true)}>선택한 행</button>}
      {(source.sqlite || source.linked) && <>
        {!full && state.results?.cached && <button type="button" className="secondary small" disabled={busy}
          title={time.format(state.results.cached.data.captured) + "에 조회한 결과로 돌아갑니다."} onClick={state.restoreCache}>
          <Database size={13} aria-hidden /> 캐시 사용
        </button>}
        {!busy ? <button type="button" className="secondary small" aria-pressed={full} onClick={() => void refresh()}
          title="현재 편집 내용과 관계없이 마지막으로 실행한 조회와 같은 조건을 사용합니다. 최대 10,000행, 128열, 8 MiB입니다.">
          <RefreshCw size={13} aria-hidden /> {full ? "새로고침" : "전체 조회"}
        </button> : <button type="button" className="secondary small" disabled={state.cancelling} onClick={cancel}>
          <Square size={13} aria-hidden /> {state.cancelling ? "중단 요청 중" : "조회 중단"}</button>}
        {full && <select aria-label="자동 새로고침" disabled={busy || !!state.error} value={interval} onChange={event => setInterval(Number(event.target.value))}>
          <option value={0}>자동 갱신 끔</option>
          <option value={15}>15초마다</option><option value={60}>1분마다</option><option value={300}>5분마다</option>
        </select>}
      </>}
    </div>
  </div>;
}

function layoutKey(sheets: Sheet[], columns: number[], fields: CalculatedField[], controls: FilterControl[]) {
  return JSON.stringify([sheets.map(page => [page.name, page.charts.map(({ id: _id, ...chart }) => chart)]),
    [...columns].sort((a, b) => a - b), fields,
    [...controls].sort((a, b) => a.column - b.column).map(item => [item.column, item.mode, item.name])]);
}

function Dashboard({ source, state, data: raw, pause, close }: {
  source: BiSource; state: DatasetState; data: BiSnapshot; pause: (value: boolean) => void; close: () => void;
}) {
  const project = useContext(BiProjectContext);
  const initial = source.linked?.initial;
  const [fields, setFields] = useState<CalculatedField[]>(initial?.fields ?? []);
  const { data, stats } = useMemo(() => calculateFields(raw, fields), [raw, fields]);
  const rounded = stats.reduce((n, item) => n + item.rounded, 0);
  const missing = stats.reduce((n, item) => n + item.missing, raw.missing);
  const [sheets, setSheets] = useState(() => {
    if (initial) return splitPages(initial.charts, initial.pages);
    const first = createChart(1, data);
    const second = createChart(2, data);
    return splitPages(first.dimension === second.dimension && first.measure === second.measure ? [first] : [first, second]);
  });
  const [page, setPage] = useState(0);
  const panelId = useId();
  const charts = sheets[page].charts;
  const allCharts = useMemo(() => sheets.flatMap(sheet => sheet.charts), [sheets]);
  const nextId = useRef(allCharts.length + 1);
  function setCharts(next: ChartSpec[]) {
    setSheets(sheets.map((sheet, i) => i === page ? { ...sheet, charts: next } : sheet));
  }
  const [current, setCurrent] = useState(initial?.saved);
  const [pendingColumns, setPendingColumns] = useState(initial?.filterColumns ?? []);
  const [controls, setControls] = useState<FilterControl[]>(initial?.controls ?? []);
  const [panel, setPanel] = useState<"save" | "library" | "discard" | "fields" | "add" | "manage" | "refresh" | null>(null);
  const [filters, setFilters] = useState<Parameter[]>([]);
  const filterColumns = Array.from(new Set([...pendingColumns,
    ...filters.flatMap(filter => filter.axis === undefined ? [filter.column] : [filter.column, filter.axis])]));
  const layout = layoutKey(sheets, filterColumns, fields, controls);
  const [baseline, setBaseline] = useState(layout);
  const dirty = !!project && baseline !== layout;
  const [selection, setSelection] = useState<ChartSelection | null>(null);
  const [editing, setEditing] = useState<number | null>(null);
  const [building, setBuilding] = useState<number | null>(null);
  const [diagnosing, setDiagnosing] = useState<number | null>(null);
  const [exporting, setExporting] = useState<BiExportRequest | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [hovered, setHovered] = useState<number | null>(null);
  const drag = useRef<number | null>(null);
  const board = useRef<HTMLDivElement>(null);
  // A timer, a filter action or a page change can remove the focused element.
  // Keep subsequent presentation keys in this dialog, away from the workspace.
  useLayoutEffect(() => {
    if (!expanded || document.activeElement !== document.body || !board.current?.closest("dialog[open]")) return;
    if (!board.current.closest("dialog")?.querySelector("dialog[open]")) {
      document.getElementById(panelId + "-" + page)?.focus({ preventScroll: true });
    }
  });
  const dark = useContext(ColorSchemeContext) === "dark";
  const indices = useMemo(() => filterIndices(data, filters), [data, filters]);
  const reports = useMemo(() => charts.map(chart => chartReport(data, chart, indices)), [data, charts, indices]);
  const active = charts.find(chart => chart.id === editing);
  const report = reports.find(item => item.chart.id === diagnosing);
  function label(column: number) {
    const custom = controls.find(item => item.column === column)?.name;
    if (!custom) return columnName(data, column);
    return data.columns.some((_, i) => i !== column && columnName(data, i) === custom)
      ? custom + " (" + columnName(data, column) + ")" : custom;
  }
  const filterNames = filters.map(filter => label(filter.column)
    + (filter.axis !== undefined ? " × " + label(filter.axis) : "")
    + (filter.range ? " · " : " = ") + filter.values.map(value => value.label).join(", "));
  const chosen = reports.find(item => item.chart.id === selection?.id);
  const selected = chosen?.summary.groups.filter(point => selection?.keys.has(point.key)) ?? [];
  const notice = state.busy ? state.cancelling ? "중단 요청을 보냈습니다. 조회 결과를 기다리고 있습니다."
    : "전체 조회 중입니다. 완료되면 차트를 갱신합니다." : state.error;
  const stale = state.results?.stale;
  const origin = [state.results?.reused && "캐시 사용 중", state.error ? "이전 결과" : stale && "오래된 결과"].filter(Boolean).join(" · ");

  function clearChartState() {
    setEditing(null);
    setSelection(null);
    setHovered(null);
    drag.current = null;
  }
  function visit(index: number) {
    const grid = board.current;
    if (grid) {
      // In narrow windows the outer dialog scrolls instead of the chart grid.
      grid.scrollTop = 0;
      const dialog = grid.closest("dialog");
      if (dialog) dialog.scrollTop = 0;
    }
    setPage(index);
    clearChartState();
  }
  function editPage(change: PageEdit | Extract<PageChange, { kind: "transfer" }>) {
    const action = change.kind === "add" ? { ...change, chart: createChart(nextId.current, raw) }
      : change.kind === "duplicate" ? { ...change, firstId: nextId.current } : change;
    const next = changePage(sheets, page, action);
    if (!next) return;
    if (change.kind === "add") nextId.current++;
    if (change.kind === "duplicate") nextId.current += charts.length;
    setSheets(next.sheets);
    visit(next.index);
    show(null);
  }
  function transfer(chartId: number, to: number) {
    editPage({ kind: "transfer", chartId, to });
  }
  function viewMode(value: boolean) {
    clearChartState();
    setBuilding(null);
    setExpanded(value);
  }

  function addFilter(next: Parameter, control?: FilterControl) {
    setFilters([...filters.filter(filter => filterKey(filter) !== filterKey(next)), next]);
    if (next.axis === undefined) {
      const setting = control ?? { column: next.column, mode: "value",
        name: controls.find(item => item.column === next.column)?.name ?? "" };
      const others = controls.filter(item => item.column !== next.column);
      setControls(setting.mode === "value" && !setting.name ? others : [...others, setting]);
    }
    setSelection(null);
    setPendingColumns(pendingColumns.filter(column => column !== next.column && column !== next.axis));
    setBuilding(null);
  }
  function removeFilter(target: Parameter | number) {
    const remaining = filters.filter(item => item !== target);
    const pending = pendingColumns.filter(column => column !== target);
    setControls(controls.filter(({ column }) => pending.includes(column)
      || remaining.some(item => item.column === column || item.axis === column)));
    setPendingColumns(pending);
    setFilters(remaining);
    setSelection(null);
    setBuilding(null);
  }
  function move(id: number, position: number) {
    const chart = charts.find(entry => entry.id === id);
    if (!chart || position < 0 || position >= charts.length) return;
    const next = charts.filter(entry => entry.id !== id);
    next.splice(position, 0, chart);
    setCharts(next);
  }
  function openExport(item?: Report) {
    const items: ExportChart[] = [];
    for (const report of item ? [item] : reports) {
      const svg = board.current?.querySelector<SVGSVGElement>('[data-chart="' + report.chart.id + '"] .bi-plot > svg');
      if (!svg) return;
      items.push(exportChart(report, data, svg));
    }
    pause(true);
    const named = !!pageSettings(sheets);
    setExporting({ name: current?.name || "결과 대시보드", charts: items, dark, dashboard: !item,
      book: !item && named ? { sheets, page, data, indices } : undefined,
      pageLabel: named ? sheets[page].name + " (" + (page + 1) + "/" + sheets.length + ")" : "",
      scope: [scopes[data.scope], number(indices.length) + "행", "공통 필터 " + filters.length + "개"].join(" · "),
      captured: time.format(data.captured) + " · " + zone });
  }
  function newChart() {
    const id = nextId.current++;
    setCharts([...charts, createChart(id, raw)]);
    setEditing(id);
    requestAnimationFrame(() => board.current?.querySelector('[data-chart="' + id + '"]')?.scrollIntoView({ block: "nearest" }));
  }

  function show(next: typeof panel) {
    setPanel(next);
    pause(next !== null);
  }
  function changeFields(next: CalculatedField[]) {
    if (next.length === fields.length) {
      const changed = (column: number) => column >= raw.columns.length &&
        changesFilter(fields[column - raw.columns.length], next[column - raw.columns.length]);
      const reset = filters.filter(f => changed(f.column) || (f.axis !== undefined && changed(f.axis)));
      setControls(controls.flatMap(item => !changed(item.column) ? [item]
        : item.name ? [{ ...item, mode: "value" as const }] : []));
      if (reset.length) {
        const keep = filters.filter(f => !reset.includes(f));
        setFilters(keep);
        setPendingColumns(filterColumns.filter(i => !keep.some(f => f.column === i || f.axis === i)));
      }
    }
    setFields(next);
    setSelection(null);
    setBuilding(null);
    show(null);
  }
  const bindings = { charts: allCharts, fields, filters, pendingColumns };
  function dropField(index: number) {
    const next = removeField(index, raw.columns.length, bindings);
    setSheets(splitPages(next.charts, pageSettings(sheets)));
    setFilters(next.filters);
    setPendingColumns(next.pendingColumns);
    const removed = raw.columns.length + index;
    setControls(controls.map(item => item.column > removed ? { ...item, column: item.column - 1 } : item));
    changeFields(next.fields);
  }
  async function apply(saved: SavedDashboard) {
    const restored = await restoreLayout(saved.layout, raw.columns, state.masks);
    const pages = splitPages(restored.charts, restored.pages);
    setSheets(pages);
    visit(0);
    setFields(restored.fields ?? []);
    setBaseline(layoutKey(pages, restored.filterColumns, restored.fields ?? [], restored.controls ?? []));
    setControls(restored.controls ?? []);
    nextId.current = restored.charts.length + 1;
    setCurrent(saved);
    setBuilding(null);
    setFilters([]);
    setPendingColumns(restored.filterColumns);
    state.setInterval(0);
    show(null);
  }
  return <Dialog title="결과 대시보드" className="bi-dashboard" busy={false} interceptEscape={dirty}
    onKeyDown={event => {
      if (!expanded || event.defaultPrevented || event.nativeEvent.isComposing || event.altKey || event.ctrlKey ||
        event.shiftKey || event.metaKey || (event.target as Element).closest("dialog") !== event.currentTarget) return;
      if (event.key === "Escape") {
        event.preventDefault();
        viewMode(false);
      } else if (sheets.length > 1 && !(event.target as Element).closest("input,select,textarea")) {
        if (event.key.startsWith("Arrow") && (event.target as Element).closest("[role=tab],[role=button]")) return;
        const step = event.key === "ArrowLeft" || event.key === "PageUp" ? -1 :
          event.key === "ArrowRight" || event.key === "PageDown" ? 1 : 0;
        if (step) { event.preventDefault(); visit(nextPage(page, sheets.length, step)); }
      }
    }}
    onClose={() => dirty ? show("discard") : close()}
    headingActions={<div className="bi-library-actions">
      {current && <span role="status" title={current.name}>{current.name} · v{current.revision}{dirty && " · 변경됨"}</span>}
      {!current && dirty && <span role="status">저장 안 됨</span>}
      {project && !expanded && <>
        <button type="button" className="secondary small" aria-label="저장한 대시보드" title="저장한 대시보드"
          disabled={state.busy} onClick={() => show("library")}><FolderOpen size={14} aria-hidden /><span>불러오기</span></button>
        <button type="button" className="secondary small" aria-label="대시보드 저장" title="대시보드 저장"
          disabled={state.busy} onClick={() => show("save")}><Save size={14} aria-hidden /><span>저장</span></button>
      </>}
    </div>}>
    <div className="bi-body" data-expanded={expanded}>
    {!expanded && <SourceBar source={source} state={state} data={data} inspect={() => show("refresh")} />}
    {notice ? <div className="bi-notice" role={state.busy ? "status" : "alert"}>
      {notice}{!state.busy && " 이전 결과를 표시하고 있습니다. 자동 갱신은 꺼졌습니다."}</div>
      : origin && <div className="bi-notice bi-freshness" role="status" data-warn={stale}>
        <Clock3 size={14} aria-hidden /><strong>{origin}</strong>
        {expanded && <span>{time.format(data.captured)} · {zone}</span>}
        <span>{data.scope === "dataset" ? "새로고침하면 원본을 다시 조회합니다."
          : source.sqlite ? "최신 값은 전체 조회로 확인하세요." : "결과 표에서 다시 조회하세요."}</span>
        {data.scope === "dataset" && expanded &&
          <button type="button" className="bi-link" onClick={() => void state.refresh()}>새로고침</button>}
      </div>}
    <div className="bi-toolbar">
      <div className="bi-actions">
        <button type="button" className="secondary small" aria-expanded={building !== null} onClick={() => setBuilding(building === null ? 0 : null)}>
          <Filter size={14} aria-hidden /> 공통 필터</button>
        {pendingColumns.map(column => <span className="bi-filter-tag bi-unset" key={column}>
          <button type="button" className="bi-chip" title={columnName(data, column)} onClick={() => setBuilding(column)}>
            <span>{label(column)} · 값 선택</span></button>
          <button type="button" className="bi-chip-remove" aria-label={label(column) + " 필터 삭제"}
            onClick={() => removeFilter(column)}><X size={12} aria-hidden /></button>
        </span>)}
        {filters.map((filter, i) => filter.accepts && !filter.range
          ? <button type="button" key={filterKey(filter)} className="bi-chip" title={filterNames[i]}
            onClick={() => removeFilter(filter)}><span>{filterNames[i]}</span><X size={12} aria-label="해제" /></button>
          : <span className="bi-filter-tag" key={filterKey(filter)}>
            <button type="button" className="bi-chip" title={filterNames[i]} onClick={() => setBuilding(filter.column)}>
              <span>{filterNames[i]}</span></button>
            <button type="button" className="bi-chip-remove" aria-label={label(filter.column) + " 필터 해제"}
              onClick={() => removeFilter(filter)}><X size={12} aria-hidden /></button>
          </span>)}
        {(!!filters.length || !!pendingColumns.length) && <button type="button" className="bi-link"
          onClick={() => { setFilters([]); setPendingColumns([]); setControls([]); setSelection(null); setBuilding(null); }}>필터 모두 해제</button>}
        <span role="status">필터 결과 {number(indices.length)}행</span>
      </div>
      <div className="bi-actions">
        {!expanded && <button type="button" className="secondary small" aria-label="계산 필드" disabled={state.busy}
          onClick={() => show("fields")}><Calculator size={14} aria-hidden /> 계산 필드{fields.length ? " " + fields.length : ""}</button>}
        {!expanded && <button type="button" className="primary small" disabled={charts.length >= maxPageCharts} onClick={newChart}
          title={charts.length >= maxPageCharts ? "페이지당 차트 6개까지 · 페이지를 추가하세요" : undefined}>
          <Plus size={14} aria-hidden /> 차트 추가</button>}
        <button type="button" className="secondary small bi-download" aria-label="대시보드 내보내기" title="대시보드 내보내기"
          disabled={state.busy} onClick={() => openExport()}>
          <Download size={14} aria-hidden /> <span>대시보드 내보내기</span></button>
        <button type="button" className="icon-button" aria-label={expanded ? "편집 화면으로" : "보기 모드"}
          title={expanded ? "편집 화면으로 (Esc)" : "보기 모드 · 전체 화면과 자동 전환"} onClick={() => viewMode(!expanded)}>
          {expanded ? <Minimize2 size={16} /> : <Maximize2 size={16} />}</button>
      </div>
    </div>
    {building !== null && <BiFilterEditor key={building} column={building} data={data} choose={setBuilding}
      controls={controls} filters={filters} add={addFilter} close={() => setBuilding(null)} />}
    {!!selected.length && chosen && <div className="bi-selected">
      <strong>{selected.length}개 그룹 선택</strong>
      <span>{selected.map(point => point.label).join(", ")}</span>
      {(chosen.chart.dimension !== null || chosen.chart.kind === "histogram") && <button type="button" className="secondary small" onClick={() => {
        const filter = chartFilter(chosen.chart, selected);
        if (filter) addFilter(filter);
      }}>공통 필터로 적용</button>}
      <button type="button" className="bi-link" onClick={() => setSelection(null)}>선택 해제</button>
    </div>}
    <BiPageBar sheets={sheets} index={page} expanded={expanded} panelId={panelId} drag={drag} select={visit}
      hold={building !== null || !!selected.length || !!exporting || diagnosing !== null || !!panel || !!state.error}
      manage={adding => show(adding ? "add" : "manage")} transfer={transfer} />
    <div className="bi-layout" role="tabpanel" id={panelId} aria-labelledby={panelId + "-" + page}>
      <div className="bi-grid" ref={board}>
        {reports.map((item, i) => {
          const { chart, summary, title, subtitle } = item;
          const id = chart.id;
          const from = hovered === id ? charts.findIndex(c => c.id === drag.current) : -1;
          return <section className="bi-tile" data-chart={id} data-active={editing === id}
            data-drop={from < 0 || from === i ? undefined : from < i ? "after" : "before"}
            aria-label={title} key={id} onDragOver={event => {
              if (drag.current === null) return;
              event.preventDefault();
              setHovered(id);
            }} onDragLeave={event => {
              if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) return;
              setHovered(current => current === id ? null : current);
            }} onDrop={event => {
              if (drag.current === null) return;
              event.preventDefault();
              move(drag.current, i);
              drag.current = null;
              setHovered(null);
            }}>
            <header>
              {!expanded && <button type="button" className="bi-grip" title="다른 차트나 페이지 탭으로 끌기 · 좌우 방향키로 순서 변경" aria-label={"차트 " + (i + 1) + " 순서 변경"}
                draggable onDragStart={event => { drag.current = id; event.dataTransfer.effectAllowed = "move"; }}
                onDragEnd={() => { setHovered(null); drag.current = null; }}
                onKeyDown={event => {
                  if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
                    event.preventDefault(); move(id, i + (event.key === "ArrowRight" ? 1 : -1));
                  }
                }}><GripVertical size={16} /></button>}
              <div><h3 title={title}>{title}</h3><p title={subtitle}>{subtitle}</p></div>
              {!expanded && <button type="button" className="icon-button" aria-pressed={editing === id} title="차트 설정"
                aria-label="차트 설정" onClick={() => setEditing(editing === id ? null : id)}><SlidersHorizontal size={16} /></button>}
              <button type="button" className="icon-button" aria-label="차트 내보내기" title="차트 내보내기" disabled={state.busy} onClick={() => openExport(item)}>
                <Download size={16} /></button>
            </header>
            <div className="bi-plot">
              <ReportPlot report={item} data={data} dark={dark}
                onSelect={(key, additive, extend) => setSelection(previous =>
                  selectPoint(previous, id, summary.groups.map(point => point.key), key, additive, extend))}
                selected={selection?.id === id ? selection.keys : undefined} />
            </div>
            <footer><span>{chart.kind === "box" || chart.kind === "range" ? "전체 평균" : "전체 집계값"} <strong
              title={summary.total ?? undefined}>{summary.approximate && "≈ "}{summary.total ?? "없음"} {chart.kind === "histogram" ? "행" : chart.unit}</strong></span>
              <button type="button" className="bi-link" disabled={state.busy} onClick={() => { pause(true); setDiagnosing(id); }}>
                <TableProperties size={14} aria-hidden />데이터 검증</button></footer>
          </section>;
        })}
      </div>
      {active && <BiInspector data={data} chart={active} fields={fields} close={() => setEditing(null)} update={patch => {
        setCharts(charts.map(item => item === active ? { ...item, ...patch } : item));
        if (selection?.id === active.id) setSelection(null);
      }} remove={charts.length <= 1 ? undefined : () => {
        setCharts(charts.filter(item => item !== active)); setEditing(null); setSelection(null);
      }}>
        {sheets.length > 1 && <label>다른 페이지로 이동
          <select value="" disabled={charts.length === 1 || !sheets.some((s, i) => i !== page && s.charts.length < maxPageCharts)}
            onChange={event => transfer(active.id, Number(event.target.value))}>
            <option value="" disabled>{charts.length === 1 ? "페이지에 차트 1개 필요" : "페이지 선택"}</option>
            {sheets.map((sheet, i) => i !== page && <option key={sheet.name} value={i}
              disabled={sheet.charts.length >= maxPageCharts}>{sheet.name}</option>)}
          </select>
        </label>}
      </BiInspector>}
    </div>
    {!panel && !report && !exporting && <BiChartTips board={board} reports={reports} />}
    <footer className="bi-bottom">
      <span>{data.scope === "dataset" ? "SQLite 읽기 전용" : "화면에 불러온 행만 분석"} · {raw.columns.length}열
        {!!fields.length && " · 계산 필드 " + fields.length + "개"}{!!rounded && " · 계산 반올림 " + number(rounded) + "셀"}
        {!!data.omitted && " · 마스킹 " + data.omitted + "열 제외"}{!!missing && " · 분석 불가 " + number(missing) + "셀"}</span>
      <span>{expanded ? (sheets.length > 1 ? "Page Up / Down 페이지 이동 · " : "") + "F11 전체 화면 · Esc 편집 화면"
        : "Ctrl 개별 선택 · Shift 범위 선택 · 필터 값은 창을 닫으면 삭제"}</span>
    </footer>
    {report && <BiDiagnostics report={report} data={data} count={indices.length} initial={selection?.id === report.chart.id ? selected[0]?.key : undefined}
      origin={origin} filterNames={filterNames.join(" · ")} close={() => { setDiagnosing(null); pause(false); }} />}
    {panel === "refresh" && <BiRefreshDialog state={state} cacheable={!!source.sqlite} close={() => show(null)} />}
    {exporting && <BiExport request={origin ? { ...exporting, scope: exporting.scope + " · " + origin } : exporting}
      close={() => { setExporting(null); pause(false); }} />}
    {(panel === "add" || panel === "manage") && <BiPageDialog sheets={sheets} index={page} adding={panel === "add"}
      edit={editPage} close={() => show(null)} />}
    {panel === "fields" && <BiFieldEditor data={data} sourceCount={raw.columns.length} fields={fields} masks={state.masks} charts={allCharts}
      usage={column => fieldUsage(column, bindings)} update={changeFields} remove={dropField} close={() => show(null)} />}
    {panel === "save" && project && <BiSave project={project} source={source} columns={raw.columns} charts={allCharts} pages={pageSettings(sheets)} fields={fields}
      filterColumns={filterColumns} controls={controls} current={current} close={() => show(null)} complete={saved => {
        setCurrent(saved); setBaseline(layout); state.savedVersion(saved); show(null);
      }} />}
    {panel === "library" && project && <BiLibrary key={project.id} projectId={project.id} projectName={project.name} mode="apply"
      choose={apply} deleted={id => { if (current?.id === id) setCurrent(undefined); }} close={() => show(null)} />}
    {panel === "discard" && <Dialog title="변경한 차트 닫기" className="bi-discard" role="alertdialog" busy={false} onClose={() => show(null)}>
      <div className="bi-confirm">저장하지 않은 페이지와 차트, 계산 필드, 공통 필터 열 설정이 사라집니다.
        <div className="dialog-actions">
          <button type="button" className="secondary small" onClick={() => show(null)}>계속 편집</button>
          <button type="button" className="secondary small" onClick={close}>저장하지 않고 닫기</button>
          <button type="button" className="primary small" onClick={() => show("save")}>저장</button>
        </div>
      </div>
    </Dialog>}
    </div>
  </Dialog>;
}

export default function BiDashboard({ source, close, opening }: { source: BiSource; close: () => void; opening?: Reading }) {
  const [paused, pause] = useState(false);
  const state = useBiDataset(source, paused, opening);
  if (state.data) return <Dashboard source={source} data={state.data} state={state} pause={pause} close={close} />;
  return <Dialog title="결과 대시보드" className="bi-dashboard" busy={false} onClose={close}>
    <div className="bi-loading"><p role="status">{state.error || "분석할 데이터를 준비하고 있습니다."}</p>
      {state.error && <button type="button" className="secondary small" onClick={state.retry}>다시 시도</button>}</div>
  </Dialog>;
}
