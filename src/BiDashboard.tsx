import { useContext, useEffect, useMemo, useRef, useState } from "react";
import { Calculator, Download, Filter, FolderOpen, GripVertical, Maximize2, Minimize2, Plus, RefreshCw, Save,
  SlidersHorizontal, Square, TableProperties, X } from "lucide-react";
import { Dialog } from "./Dialog";
import { BiChart } from "./BiChart";
import { BiLibrary } from "./BiLibrary";
import { BiSave } from "./BiSave";
import { BiFieldEditor } from "./BiFieldEditor";
import { calculateFields } from "./biCalculate";
import { changesFilter, fieldUsage, removeField, type CalculatedField } from "./biFields";
import { BiProjectContext, type SavedDashboard } from "./biStorage";
import { restoreLayout } from "./biLayout";
import { BiDiagnostics, BiInspector, chartSettings, scopes, type ChartSpec, type Report } from "./BiInspector";
import { BiExport, type BiExportRequest, type ExportChart } from "./BiExport";
import { columnName, filterIndices, filterKey, inferGrouping, optionsFor, type BiSnapshot, type BiSource, type Parameter } from "./biData";
import { analyze, chartFilter } from "./biAnalysis";
import { useBiDataset } from "./useBiDataset";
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

function SourceBar({ source, state, data }: { source: BiSource; state: DatasetState; data: BiSnapshot }) {
  const { choosePage, busy, refresh, interval, setInterval, cancel, duration } = state;
  const full = data.scope === "dataset";
  return <div className="bi-source">
    <div>
      <strong title={source.title}>{source.title}</strong>
      <span>{scopes[data.scope]} · {number(data.rows.length)}행</span>
      <span>{full ? "조회" : "복사"} {time.format(data.captured)} · {zone}{full && " · " + number(duration) + " ms"}</span>
    </div>
    <div className="bi-actions" role="group" aria-label="분석 데이터 범위">
      {!source.linked && <button type="button" className="secondary small" aria-pressed={data.scope === "page"} disabled={busy}
        onClick={() => choosePage(false)}>현재 페이지</button>}
      {!!source.selected?.size && <button type="button" className="secondary small" aria-pressed={data.scope === "selected"} disabled={busy}
        onClick={() => choosePage(true)}>선택한 행</button>}
      {(source.sqlite || source.linked) && <>
        {!busy ? <button type="button" className="secondary small" aria-pressed={full} onClick={() => void refresh()}
          title="현재 편집 내용과 관계없이 마지막으로 실행한 조회와 같은 조건을 사용합니다. 최대 10,000행, 128열, 8 MiB입니다.">
          <RefreshCw size={13} aria-hidden /> {full ? "새로고침" : "전체 조회"}
        </button> : <button type="button" className="secondary small" onClick={cancel}><Square size={13} aria-hidden /> 조회 중단</button>}
        {full && <select aria-label="자동 새로고침" disabled={busy || !!state.error} value={interval} onChange={event => setInterval(Number(event.target.value))}>
          <option value={0}>자동 갱신 끔</option>
          <option value={15}>15초마다</option><option value={60}>1분마다</option><option value={300}>5분마다</option>
        </select>}
      </>}
    </div>
  </div>;
}

function FilterBuilder({ data, initial, add, close }: { data: BiSnapshot; initial: number; add: (filter: Parameter) => void; close: () => void }) {
  const [column, change] = useState(initial);
  const [term, setTerm] = useState("");
  const [key, setKey] = useState<string | null>(null);
  const { options, limited } = useMemo(() => optionsFor(data, column, term), [data, column, term]);
  const index = key === null ? 0 : options.findIndex(option => option.key === key);
  const selected = options[index];
  // Retain even the default option by identity when rows arrive in a different order.
  useEffect(() => {
    if (key === null && selected) setKey(selected.key);
  }, [key, selected]);
  return <div className="bi-filter-editor" role="group" aria-label="공통 필터 설정">
    <select aria-label="필터 열" value={column} onChange={event => { change(Number(event.target.value)); setTerm(""); setKey(null); }}>
      {data.columns.map((_, i) => <option key={i} value={i}>{columnName(data, i)}</option>)}
    </select>
    <input type="search" aria-label="필터 값 검색" placeholder="값 검색" maxLength={160}
      value={term} onChange={event => { setTerm(event.target.value); setKey(null); }} />
    <select aria-label="필터 값" disabled={!options.length} value={index} onChange={event => setKey(options[Number(event.target.value)].key)}>
      {index < 0 && options.length > 0 && <option disabled value={-1}>값을 다시 선택하세요</option>}
      {options.length ? options.map((option, i) => <option key={i} value={i}>{option.label}</option>) : <option>결과 없음</option>}
    </select>
    {limited && <span>첫 200개 표시</span>}
    <button type="button" className="primary small" disabled={!selected} onClick={() => add({ column, values: [selected] })}>적용</button>
    <button type="button" className="secondary small" onClick={close}>취소</button>
  </div>;
}

function layoutKey(charts: ChartSpec[], columns: number[], fields: CalculatedField[]) {
  return JSON.stringify([charts.map(({ id: _id, ...chart }) => chart), [...columns].sort((a, b) => a - b), fields]);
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
  const [charts, setCharts] = useState(() => {
    if (initial) return initial.charts;
    const first = createChart(1, data);
    const second = createChart(2, data);
    return first.dimension === second.dimension && first.measure === second.measure ? [first] : [first, second];
  });
  const nextId = useRef(charts.length + 1);
  const [current, setCurrent] = useState(initial?.saved);
  const [pendingColumns, setPendingColumns] = useState(initial?.filterColumns ?? []);
  const [panel, setPanel] = useState<"save" | "library" | "discard" | "fields" | null>(null);
  const [filters, setFilters] = useState<Parameter[]>([]);
  const filterColumns = Array.from(new Set([...pendingColumns,
    ...filters.flatMap(filter => filter.axis === undefined ? [filter.column] : [filter.column, filter.axis])]));
  const layout = layoutKey(charts, filterColumns, fields);
  const [baseline, setBaseline] = useState(layout);
  const dirty = !!project && baseline !== layout;
  const [selection, setSelection] = useState<{ id: number; keys: Set<string> } | null>(null);
  const [editing, setEditing] = useState<number | null>(null);
  const [building, setBuilding] = useState<number | null>(null);
  const [diagnosing, setDiagnosing] = useState<number | null>(null);
  const [exporting, setExporting] = useState<BiExportRequest | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [hovered, setHovered] = useState<number | null>(null);
  const drag = useRef<number | null>(null);
  const board = useRef<HTMLDivElement>(null);
  const dark = document.documentElement.dataset.colorScheme === "dark";
  const indices = useMemo(() => filterIndices(data, filters), [data, filters]);
  const reports = useMemo(() => charts.map(chart => {
    const summary = analyze(data, chart, indices);
    const description = chartSettings(data, chart);
    const subtitle = (chart.title.trim() ? description + " · " : "") + "집계 " + number(summary.used) + "행"
      + (summary.skipped ? " · 제외 " + number(summary.skipped) + "행" : "")
      + (summary.totalGroups > summary.groups.length ? " · " + number(summary.totalGroups) + "개 그룹 중 " + summary.groups.length + "개 표시" : "")
      + (chart.kind === "pie" || chart.kind === "donut" ? " · 표시한 값 기준 비율" : "");
    return { chart, title: chart.title.trim() || description, subtitle, summary };
  }), [data, charts, indices]);
  const active = charts.find(chart => chart.id === editing);
  const report = reports.find(item => item.chart.id === diagnosing);
  const filterNames = filters.map(filter => columnName(data, filter.column)
    + (filter.axis !== undefined ? " × " + columnName(data, filter.axis) : "")
    + " = " + filter.values.map(value => value.label).join(", "));
  const chosen = reports.find(item => item.chart.id === selection?.id);
  const selected = chosen?.summary.groups.filter(point => selection?.keys.has(point.key)) ?? [];
  const notice = state.error || (state.busy ? "전체 조회 중입니다. 완료되면 차트를 갱신합니다." : "");

  function addFilter(next: Parameter) {
    setFilters([...filters.filter(filter => filterKey(filter) !== filterKey(next)), next]);
    setSelection(null);
    setPendingColumns(pendingColumns.filter(column => column !== next.column && column !== next.axis));
    setBuilding(null);
  }
  function move(id: number, position: number) {
    const chart = charts.find(entry => entry.id === id);
    if (!chart || position < 0 || position >= charts.length) return;
    const next = charts.filter(entry => entry.id !== id);
    next.splice(position, 0, chart);
    setCharts(next);
  }
  function choose(id: number, key: string, additive: boolean) {
    const keys = new Set(additive && selection?.id === id ? selection.keys : []);
    if (keys.has(key) || (!additive && selection?.id === id && selection.keys.size === 1 && selection.keys.has(key))) keys.delete(key);
    else keys.add(key);
    setSelection(keys.size ? { id, keys } : null);
  }
  function openExport(item?: Report) {
    const items: ExportChart[] = [];
    for (const { chart, summary, title, subtitle } of item ? [item] : reports) {
      const svg = board.current?.querySelector<SVGSVGElement>('[data-chart="' + chart.id + '"] .bi-plot > svg');
      if (!svg) return;
      const total = [
        chart.kind === "box" || chart.kind === "range" ? "전체 평균" : "전체 집계값",
        (summary.approximate ? "≈ " : "") + (summary.total ?? "없음"),
        chart.kind === "histogram" ? "행" : chart.unit,
      ].join(" ").trim();
      items.push({ title, subtitle, total, svg: svg.cloneNode(true) as SVGSVGElement, summary: {
        kind: chart.kind, axis: chart.axis === undefined ? null : data.columns[chart.axis],
        dimension: chart.dimension === null ? null : data.columns[chart.dimension],
        measure: chart.measure === null ? null : data.columns[chart.measure],
        rollup: chart.rollup, groups: summary.groups,
      } });
    }
    pause(true);
    setExporting({ name: current?.name || "결과 대시보드", charts: items, dark, dashboard: !item,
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
  const bindings = { charts, fields, filters, pendingColumns };
  function dropField(index: number) {
    const next = removeField(index, raw.columns.length, bindings);
    setCharts(next.charts);
    setFilters(next.filters);
    setPendingColumns(next.pendingColumns);
    changeFields(next.fields);
  }
  async function apply(saved: SavedDashboard) {
    const restored = await restoreLayout(saved.layout, raw.columns, state.masks);
    setCharts(restored.charts);
    setFields(restored.fields ?? []);
    setBaseline(layoutKey(restored.charts, restored.filterColumns, restored.fields ?? []));
    nextId.current = restored.charts.length + 1;
    setCurrent(saved);
    setSelection(null);
    setEditing(null);
    setBuilding(null);
    setFilters([]);
    setPendingColumns(restored.filterColumns);
    state.setInterval(0);
    show(null);
  }
  return <Dialog title="결과 대시보드" className="bi-dashboard" busy={false} interceptEscape={dirty}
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
    {!expanded && <SourceBar source={source} state={state} data={data} />}
    {notice && <div className="bi-notice" role={state.error ? "alert" : "status"}>
      {notice}{state.error && " 이전 결과를 표시하고 있습니다. 자동 갱신은 꺼졌습니다."}</div>}
    <div className="bi-toolbar">
      <div className="bi-actions">
        <button type="button" className="secondary small" aria-expanded={building !== null} onClick={() => setBuilding(building === null ? 0 : null)}>
          <Filter size={14} aria-hidden /> 공통 필터</button>
        {pendingColumns.map(column => <button type="button" key={column} className="bi-chip bi-unset" onClick={() => setBuilding(column)}>
          <span>{columnName(data, column)} · 값 선택</span></button>)}
        {filters.map((filter, i) => <button type="button" key={filterKey(filter)} className="bi-chip" title={filterNames[i]}
          onClick={() => { setFilters(filters.filter(other => other !== filter)); setSelection(null); }}>
          <span>{filterNames[i]}</span><X size={12} aria-label="해제" /></button>)}
        {(!!filters.length || !!pendingColumns.length) && <button type="button" className="bi-link"
          onClick={() => { setFilters([]); setPendingColumns([]); setSelection(null); setBuilding(null); }}>필터 모두 해제</button>}
        <span role="status">필터 결과 {number(indices.length)}행</span>
      </div>
      <div className="bi-actions">
        {!expanded && <button type="button" className="secondary small" aria-label="계산 필드" disabled={state.busy}
          onClick={() => show("fields")}><Calculator size={14} aria-hidden /> 계산 필드{fields.length ? " " + fields.length : ""}</button>}
        {!expanded && <button type="button" className="primary small" disabled={charts.length >= 6} onClick={newChart}>
          <Plus size={14} aria-hidden /> 차트 추가</button>}
        <button type="button" className="secondary small" disabled={state.busy} onClick={() => openExport()}>
          <Download size={14} aria-hidden /> 대시보드 내보내기</button>
        <button type="button" className="icon-button" aria-label={expanded ? "편집 화면으로" : "보기 모드"} title={expanded ? "편집 화면으로" : "보기 모드"}
          onClick={() => { setExpanded(!expanded); setEditing(null); }}>
          {expanded ? <Minimize2 size={16} /> : <Maximize2 size={16} />}</button>
      </div>
    </div>
    {building !== null && <FilterBuilder key={building} initial={building} data={data} add={addFilter} close={() => setBuilding(null)} />}
    {!!selected.length && chosen && <div className="bi-selected">
      <strong>{selected.length}개 그룹 선택</strong>
      <span>{selected.map(point => point.label).join(", ")}</span>
      {(chosen.chart.dimension !== null || chosen.chart.kind === "histogram") && <button type="button" className="secondary small" onClick={() => {
        const filter = chartFilter(chosen.chart, selected);
        if (filter) addFilter(filter);
      }}>공통 필터로 적용</button>}
      <button type="button" className="bi-link" onClick={() => setSelection(null)}>선택 해제</button>
    </div>}
    <div className="bi-layout">
      <div className="bi-grid" ref={board}>
        {reports.map((item, i) => {
          const { chart, summary, title, subtitle } = item;
          const id = chart.id;
          return <section className="bi-tile" data-chart={id} data-active={editing === id} data-drop={hovered === id}
            aria-label={title} key={id} onDragOver={event => {
              if (drag.current === null) return;
              event.preventDefault();
              setHovered(id);
            }} onDrop={event => {
              if (drag.current === null) return;
              event.preventDefault();
              move(drag.current, i);
              drag.current = null;
              setHovered(null);
            }}>
            <header>
              {!expanded && <button type="button" className="bi-grip" title="드래그하거나 좌우 방향키로 이동" aria-label={"차트 " + (i + 1) + " 순서 변경"}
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
              <BiChart {...chart} points={summary.groups} title={title} dark={dark} total={summary.total} totalApproximate={summary.approximate}
                unit={chart.kind === "histogram" ? "행" : chart.unit}
                axisNames={chart.dimension !== null && chart.axis !== undefined
                  ? { x: columnName(data, chart.dimension), y: columnName(data, chart.axis) } : undefined}
                onSelect={(key, additive) => choose(id, key, additive)} selected={selection?.id === id ? selection.keys : new Set()} />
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
      }} />}
    </div>
    <footer className="bi-bottom">
      <span>{data.scope === "dataset" ? "SQLite 읽기 전용" : "화면에 불러온 행만 분석"} · {raw.columns.length}열
        {!!fields.length && " · 계산 필드 " + fields.length + "개"}{!!rounded && " · 계산 반올림 " + number(rounded) + "셀"}
        {!!data.omitted && " · 마스킹 " + data.omitted + "열 제외"}{!!missing && " · 분석 불가 " + number(missing) + "셀"}</span>
      <span>Ctrl 또는 Shift로 여러 그룹 선택 · 필터 값은 창을 닫으면 삭제</span>
    </footer>
    {report && <BiDiagnostics report={report} data={data} count={indices.length} initial={selection?.id === report.chart.id ? selected[0]?.key : undefined}
      filterNames={filterNames.join(" · ")} close={() => { setDiagnosing(null); pause(false); }} />}
    {exporting && <BiExport request={exporting} close={() => { setExporting(null); pause(false); }} />}
    {panel === "fields" && <BiFieldEditor data={data} sourceCount={raw.columns.length} fields={fields} masks={state.masks} charts={charts}
      usage={column => fieldUsage(column, bindings)} update={changeFields} remove={dropField} close={() => show(null)} />}
    {panel === "save" && project && <BiSave project={project} source={source} columns={raw.columns} charts={charts} fields={fields}
      filterColumns={filterColumns} current={current} close={() => show(null)} complete={saved => {
        setCurrent(saved); setBaseline(layout); state.savedVersion(saved); show(null);
      }} />}
    {panel === "library" && project && <BiLibrary key={project.id} projectId={project.id} projectName={project.name} mode="apply"
      choose={apply} deleted={id => { if (current?.id === id) setCurrent(undefined); }} close={() => show(null)} />}
    {panel === "discard" && <Dialog title="변경한 차트 닫기" className="bi-discard" role="alertdialog" busy={false} onClose={() => show(null)}>
      <div className="bi-confirm">저장하지 않은 차트와 계산 필드, 공통 필터 열 설정이 사라집니다.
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

export default function BiDashboard({ source, close }: { source: BiSource; close: () => void }) {
  const [paused, pause] = useState(false);
  const state = useBiDataset(source, paused);
  if (state.data) return <Dashboard source={source} data={state.data} state={state} pause={pause} close={close} />;
  return <Dialog title="결과 대시보드" className="bi-dashboard" busy={false} onClose={close}>
    <div className="bi-loading"><p role="status">{state.error || "분석할 데이터를 준비하고 있습니다."}</p>
      {state.error && <button type="button" className="secondary small" onClick={state.retry}>다시 시도</button>}</div>
  </Dialog>;
}
