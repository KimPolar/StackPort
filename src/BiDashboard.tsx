import { useEffect, useMemo, useRef, useState } from "react";
import { Download, Filter, GripVertical, Maximize2, Minimize2, Plus, RefreshCw,
  SlidersHorizontal, Square, TableProperties, X } from "lucide-react";
import { Dialog } from "./Dialog";
import { BiChart } from "./BiChart";
import { BiDiagnostics, BiInspector, chartSettings, scopes, type ChartSpec, type Report } from "./BiInspector";
import { BiExport, type BiExportRequest, type ExportChart } from "./BiExport";
import { columnName, filterIndices, inferGrouping, optionsFor, type BiSnapshot, type BiSource, type Parameter } from "./biData";
import { aggregate } from "./biAggregate";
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
      <button type="button" className="secondary small" aria-pressed={data.scope === "page"} disabled={busy}
        onClick={() => choosePage(false)}>현재 페이지</button>
      {!!source.selected?.size && <button type="button" className="secondary small" aria-pressed={data.scope === "selected"} disabled={busy}
        onClick={() => choosePage(true)}>선택한 행</button>}
      {source.sqlite && <>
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

function FilterBuilder({ data, add, close }: { data: BiSnapshot; add: (filter: Parameter) => void; close: () => void }) {
  const [column, change] = useState(0);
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

function Dashboard({ source, state, data, pause }: {
  source: BiSource; state: DatasetState; data: BiSnapshot; pause: (value: boolean) => void;
}) {
  const [charts, setCharts] = useState(() => {
    const first = createChart(1, data);
    const second = createChart(2, data);
    return first.dimension === second.dimension && first.measure === second.measure ? [first] : [first, second];
  });
  const nextId = useRef(3);
  const [filters, setFilters] = useState<Parameter[]>([]);
  const [selection, setSelection] = useState<{ id: number; keys: Set<string> } | null>(null);
  const [editing, setEditing] = useState<number | null>(null);
  const [building, setBuilding] = useState(false);
  const [diagnosing, setDiagnosing] = useState<number | null>(null);
  const [exporting, setExporting] = useState<BiExportRequest | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [hovered, setHovered] = useState<number | null>(null);
  const drag = useRef<number | null>(null);
  const board = useRef<HTMLDivElement>(null);
  const dark = document.documentElement.dataset.colorScheme === "dark";
  const indices = useMemo(() => filterIndices(data, filters), [data, filters]);
  const reports = useMemo(() => charts.map(chart => {
    const summary = aggregate(data, chart, indices);
    const description = chartSettings(data, chart);
    const subtitle = (chart.title.trim() ? description + " · " : "") + "집계 " + number(summary.used) + "행"
      + (summary.skipped ? " · 제외 " + number(summary.skipped) + "행" : "")
      + (summary.totalGroups > summary.groups.length ? " · " + number(summary.totalGroups) + "개 그룹 중 " + summary.groups.length + "개 표시" : "")
      + (chart.kind === "pie" || chart.kind === "donut" ? " · 표시한 값 기준 비율" : "");
    return { chart, title: chart.title.trim() || description, subtitle, summary };
  }), [data, charts, indices]);
  const active = charts.find(chart => chart.id === editing);
  const report = reports.find(item => item.chart.id === diagnosing);
  const filterNames = filters.map(filter =>
    columnName(data, filter.column) + " = " + filter.values.map(value => value.label).join(", "));
  const chosen = reports.find(item => item.chart.id === selection?.id);
  const selected = chosen?.summary.groups.filter(point => selection?.keys.has(point.key)) ?? [];
  const notice = state.error || (state.busy ? "전체 조회 중입니다. 완료되면 차트를 갱신합니다." : "");

  function addFilter(next: Parameter) {
    setFilters([...filters.filter(filter => filter.column !== next.column), next]);
    setSelection(null);
    setBuilding(false);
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
      items.push({ title, subtitle, svg: svg.cloneNode(true) as SVGSVGElement, summary: {
        dimension: chart.dimension === null ? null : data.columns[chart.dimension],
        measure: chart.measure === null ? null : data.columns[chart.measure],
        rollup: chart.rollup, groups: summary.groups,
      } });
    }
    pause(true);
    setExporting({ charts: items, dark, dashboard: !item,
      caption: [scopes[data.scope], time.format(data.captured), zone, "공통 필터 " + filters.length + "개", number(indices.length) + "행"].join(" · ") });
  }
  function newChart() {
    const id = nextId.current++;
    setCharts([...charts, createChart(id, data)]);
    setEditing(id);
    requestAnimationFrame(() => board.current?.querySelector('[data-chart="' + id + '"]')?.scrollIntoView({ block: "nearest" }));
  }

  return <div className="bi-body" data-expanded={expanded}>
    {!expanded && <SourceBar source={source} state={state} data={data} />}
    {notice && <div className="bi-notice" role={state.error ? "alert" : "status"}>
      {notice}{state.error && " 이전 결과를 표시하고 있습니다. 자동 갱신은 꺼졌습니다."}</div>}
    <div className="bi-toolbar">
      <div className="bi-actions">
        <button type="button" className="secondary small" aria-expanded={building} onClick={() => setBuilding(!building)}>
          <Filter size={14} aria-hidden /> 공통 필터</button>
        {filters.map((filter, i) => <button type="button" key={filter.column} className="bi-chip" title={filterNames[i]}
          onClick={() => { setFilters(filters.filter(other => other !== filter)); setSelection(null); }}>
          <span>{filterNames[i]}</span><X size={12} aria-label="해제" /></button>)}
        {!!filters.length && <button type="button" className="bi-link" onClick={() => { setFilters([]); setSelection(null); }}>필터 모두 해제</button>}
        <span role="status">필터 결과 {number(indices.length)}행</span>
      </div>
      <div className="bi-actions">
        {!expanded && <button type="button" className="primary small" disabled={charts.length >= 6} onClick={newChart}>
          <Plus size={14} aria-hidden /> 차트 추가</button>}
        <button type="button" className="secondary small" disabled={state.busy} onClick={() => openExport()}>
          <Download size={14} aria-hidden /> 대시보드 내보내기</button>
        <button type="button" className="icon-button" aria-label={expanded ? "편집 화면으로" : "보기 모드"} title={expanded ? "편집 화면으로" : "보기 모드"}
          onClick={() => { setExpanded(!expanded); setEditing(null); }}>
          {expanded ? <Minimize2 size={16} /> : <Maximize2 size={16} />}</button>
      </div>
    </div>
    {building && <FilterBuilder data={data} add={addFilter} close={() => setBuilding(false)} />}
    {!!selected.length && chosen && <div className="bi-selected">
      <strong>{selected.length}개 그룹 선택</strong>
      <span>{selected.map(point => point.label).join(", ")}</span>
      {chosen.chart.dimension !== null && <button type="button" className="secondary small" onClick={() => {
        if (chosen.chart.dimension !== null) addFilter({ column: chosen.chart.dimension, values: selected.map(({ key, label }) => ({ key, label })) });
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
                onSelect={(key, additive) => choose(id, key, additive)} selected={selection?.id === id ? selection.keys : new Set()} />
            </div>
            <footer><span>전체 집계값 <strong title={summary.total ?? undefined}>{summary.approximate && "≈ "}{summary.total ?? "없음"} {chart.unit}</strong></span>
              <button type="button" className="bi-link" disabled={state.busy} onClick={() => { pause(true); setDiagnosing(id); }}>
                <TableProperties size={14} aria-hidden />데이터 검증</button></footer>
          </section>;
        })}
      </div>
      {active && <BiInspector data={data} chart={active} close={() => setEditing(null)} update={patch => {
        setCharts(charts.map(item => item === active ? { ...item, ...patch } : item));
        if (selection?.id === active.id) setSelection(null);
      }} remove={charts.length <= 1 ? undefined : () => {
        setCharts(charts.filter(item => item !== active)); setEditing(null); setSelection(null);
      }} />}
    </div>
    <footer className="bi-bottom">
      <span>{data.scope === "dataset" ? "SQLite 읽기 전용" : "화면에 불러온 행만 분석"} · {data.columns.length}열
        {!!data.omitted && " · 마스킹 " + data.omitted + "열 제외"}{!!data.missing && " · 분석 불가 " + number(data.missing) + "셀"}</span>
      <span>Ctrl 또는 Shift로 여러 그룹 선택 · 창을 닫으면 분석 종료</span>
    </footer>
    {report && <BiDiagnostics report={report} data={data} count={indices.length} initial={selection?.id === report.chart.id ? selected[0]?.key : undefined}
      filterNames={filterNames.join(" · ")} close={() => { setDiagnosing(null); pause(false); }} />}
    {exporting && <BiExport request={exporting} close={() => { setExporting(null); pause(false); }} />}
  </div>;
}

export default function BiDashboard({ source, close }: { source: BiSource; close: () => void }) {
  const [paused, pause] = useState(false);
  const state = useBiDataset(source, paused);
  return <Dialog title="결과 대시보드" className="bi-dashboard" busy={false} onClose={close}>
    {state.data ? <Dashboard source={source} data={state.data} state={state} pause={pause} />
      : <div className="bi-loading"><p role="status">{state.error || "분석할 데이터를 준비하고 있습니다."}</p>
        {state.error && <button type="button" className="secondary small" onClick={state.retry}>다시 시도</button>}</div>}
  </Dialog>;
}
