import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { invoke } from "@tauri-apps/api/core";
import { ChartColumn, ChevronRight, Database, Info, RefreshCw } from "lucide-react";
import { Dialog } from "./Dialog";
import type { TableQuery } from "./TableQueryControls";
import { columnPairs, pageStatistics, type Bucket, type ColumnStatistics, type PageStatistics, type StatCell } from "./gridStatistics";
import "./gridStatisticsDialog.css";

type Source = {
  columns: readonly string[];
  rowCount: number;
  selected?: ReadonlySet<number>;
  readCell: (row: number, column: number) => StatCell;
  snapshot: object;
  disabled?: boolean;
  table?: { profileId: string; request: TableQuery };
};
type Scope = "page" | "selected" | "table";

export function GridStatistics(props: Source) {
  const button = useRef<HTMLButtonElement>(null);
  // Freeze the displayed column order, executed filter and row indices together.
  const [source, setSource] = useState<Source | null>(null);
  useEffect(() => { setSource(null); }, [props.snapshot]);
  if (!props.columns.length) return null;
  return <>
    <button ref={button} type="button" className="secondary small" aria-haspopup="dialog"
      disabled={props.disabled} onClick={() => setSource(props)}>
      <ChartColumn size={14} aria-hidden /> 열 통계
    </button>
    {source && source.snapshot === props.snapshot && createPortal(<StatisticsDialog source={source} close={() => {
      setSource(null);
      requestAnimationFrame(() => button.current?.focus({ preventScroll: true }));
    }} />, document.body)}
  </>;
}

function columnLabel(columns: readonly string[], index: number) {
  const name = columns[index];
  if (!name) return "열 " + (index + 1);
  return columns.indexOf(name) === columns.lastIndexOf(name) ? name : name + " (" + (index + 1) + "열)";
}

function StatisticsDialog({ source, close }: { source: Source; close: () => void }) {
  const focus = useRef<HTMLSelectElement>(null);
  const [index, setIndex] = useState(0);
  const [scope, setScope] = useState<Scope>(source.selected?.size ? "selected" : "page");
  const [refresh, setRefresh] = useState(0);
  const table = source.table;
  return <Dialog title="열 통계" className="column-stats" busy={false} onClose={close} initialFocus={focus}>
    <div className="cs-controls">
      <label>분석할 열
        <select ref={focus} aria-label="분석할 열" value={index} onChange={event => setIndex(Number(event.target.value))}>
          {source.columns.map((_, i) => <option value={i} key={i}>{columnLabel(source.columns, i)}</option>)}
        </select>
      </label>
      <div className="cs-scope" role="group" aria-label="분석 범위">
        <button type="button" aria-pressed={scope === "page"} onClick={() => setScope("page")}>현재 페이지</button>
        {!!source.selected?.size && <button type="button" aria-pressed={scope === "selected"}
          onClick={() => setScope("selected")}>선택한 행</button>}
        {table && <button type="button" aria-pressed={scope === "table"} onClick={() => setScope("table")}
          title="현재 필터로 SQLite 테이블 또는 뷰를 다시 조회합니다.">조회 조건 전체</button>}
      </div>
      {scope === "table" && <button type="button" className="icon-button" aria-label="전체 통계 다시 조회"
        title="전체 통계 다시 조회" onClick={() => setRefresh(value => value + 1)}><RefreshCw size={15} aria-hidden /></button>}
    </div>
    <div className="cs-body" key={[scope, index, refresh].join("/")}>
      {scope === "table" && table
        ? <TableReport table={table} column={source.columns[index]} />
        : <PageReport source={source} index={index} selected={scope === "selected"} />}
    </div>
    <div className="cs-note">
      {scope === "table" && table ? <><Database size={14} aria-hidden /><span><bdi>{table.request.object}</bdi>
        {" · "}{table.request.filters.length ? "적용한 필터 " + table.request.filters.length + "개" : "필터 없음"}
        {" · "}열을 바꿀 때마다 SQLite에서 다시 조회합니다.</span></>
        : <><Info size={14} aria-hidden /><span>{scope === "selected" ? "현재 페이지에서 선택한 행" : "현재 페이지에 불러온 행"}의 원본 값으로 계산합니다.</span></>}
    </div>
  </Dialog>;
}

// A new keyed report owns one token. Closing, changing scope or moving to a
// different column cancels the old worker; its result never replaces a newer one.
function TableReport({ table, column }: { table: NonNullable<Source["table"]>; column: string }) {
  const [result, setResult] = useState<ColumnStatistics | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    let live = true;
    let token: string | undefined;
    const cancel = () => invoke("cancel_query", { token }).catch(() => {});
    async function run() {
      try {
        token = await invoke<string>("prepare_query");
        if (!live) await cancel();
        // Even a pre-cancelled token must be claimed so the backend releases it.
        const stats = await invoke<ColumnStatistics>("sqlite_column_statistics", { ...table, column, token });
        if (live) setResult(stats);
      } catch (e) {
        if (live) setError(String(e));
      } finally {
        token = undefined;
      }
    }
    void run();
    return () => { live = false; if (token) void cancel(); };
  }, [table, column]);
  if (error) return <div role="alert" className="cs-message"><strong>전체 통계를 불러오지 못했습니다.</strong>{error}</div>;
  if (!result) return <div role="status" className="cs-message">조회 조건에 맞는 행을 집계하고 있습니다.</div>;
  return <Summary stats={result} />;
}

function PageReport({ source, index, selected }: { source: Source; index: number; selected: boolean }) {
  const [rows] = useState(() => Array.from({ length: source.rowCount }, (_, i) => i)
    .filter(row => !selected || source.selected?.has(row)));
  const [stats] = useState(() => pageStatistics(rows.map(row => source.readCell(row, index))));
  return <><Summary stats={stats} excluded={stats.excluded} />
    {!!stats.rows && <Profile stats={stats} source={source} rows={rows} index={index} />}</>;
}

function percent(count: number, total: number) {
  if (!total) return;
  const share = count * 100 / total;
  if (share > 0 && share < 0.01) return "0.01% 미만";
  if (share > 99.99 && share < 100) return "99.99% 초과";
  return share.toLocaleString("ko-KR", { maximumFractionDigits: 2 }) + "%";
}

function Metric({ name, value, share }: { name: string; value: number | string | null; share?: string }) {
  return <div><dt>{name}</dt><dd>{value ?? "—"}{share && <> <small>({share})</small></>}</dd></div>;
}

function Summary({ stats, excluded = 0 }: { stats: ColumnStatistics; excluded?: number }) {
  const s = stats;
  const unique = s.frequencies[0]?.count === 1;
  return <>
    <dl className="cs-metrics" aria-label="열 요약">
      <Metric name="행 수" value={s.rows} />
      <Metric name="고유값" value={s.distinct} />
      <Metric name="숫자" value={s.numeric} />
      <Metric name="NULL" value={s.nulls} share={percent(s.nulls, s.rows)} />
      <Metric name="빈 문자열" value={s.empty} share={percent(s.empty, s.rows)} />
      {s.numeric > 0 && <>
        <Metric name="합계" value={s.sum} />
        <Metric name="평균" value={s.mean} />
        <Metric name="최솟값" value={s.min} />
        <Metric name="최댓값" value={s.max} />
      </>}
    </dl>
    {!!excluded && <p className="cs-alert" role="status">원본을 확인하거나 계산할 수 없는 값 {excluded}개는 행 수에만 포함했습니다.</p>}
    {s.approximate && <p className="cs-hint">일부 계산에 반올림한 값이 포함됩니다.</p>}
    {s.numeric > 0 && s.numeric < s.rows - s.nulls - excluded &&
      <p className="cs-hint">합계와 평균, 최솟값과 최댓값은 숫자 {s.numeric}개를 기준으로 계산했습니다.</p>}
    <div className="cs-graphs">
      {!!s.bins.length && <Histogram bins={s.bins} min={s.min} max={s.max} />}
      {!!s.frequencies.length && !unique && <section aria-label="자주 나온 값">
        <h3>자주 나온 값 <small>상위 {s.frequencies.length}개</small></h3>
        <Bars groups={s.frequencies} />
      </section>}
    </div>
    {unique && <p className="cs-unique">집계한 값 {s.distinct}개가 모두 한 번씩 나왔습니다.</p>}
    {!s.frequencies.length && <p className="cs-message">{!s.rows ? "조회된 행이 없습니다." : s.rows === s.nulls
      ? "모든 행이 NULL입니다." : "빈도를 계산할 수 있는 값이 없습니다."}</p>}
  </>;
}

function Histogram({ bins, min, max }: Pick<ColumnStatistics, "bins" | "min" | "max">) {
  const peak = Math.max(...bins.map(bin => bin.count));
  const [active, setActive] = useState(bins.findIndex(item => item.count === peak));
  const item = bins[active];
  return <section aria-label="숫자 분포">
    <h3>숫자 분포 <small>{bins.length}개 구간</small></h3>
    <div className="cs-histogram">
      {bins.map((bin, i) => <button type="button" key={i} aria-label={bin.label + " · " + bin.count + "개"}
        aria-pressed={active === i} onFocus={() => setActive(i)} onClick={() => setActive(i)} onPointerEnter={() => setActive(i)}>
        <span>{bin.count}</span><i style={{ height: 100 * bin.count / peak + "%" }} />
      </button>)}
    </div>
    <div className="cs-axis">
      {bins.length > 1 && <span>{min}</span>}
      <p aria-live="polite">{item.label} · <strong>{item.count}개</strong></p>
      {bins.length > 1 && <span>{max}</span>}
    </div>
  </section>;
}

function Bars({ groups }: { groups: Bucket[] }) {
  const peak = Math.max(...groups.map(item => item.count));
  return <ol className="cs-bars">{groups.map(({ label, count }, i) =>
    <li key={i}><bdi title={label}>{label}</bdi><span><i style={{ width: count * 100 / peak + "%" }} /></span><strong>{count}</strong></li>)}</ol>;
}

function Profile({ stats, source, rows, index }: { stats: PageStatistics; source: Source; rows: number[]; index: number }) {
  const [comparison, setComparison] = useState(-1);
  const pairs = comparison < 0 ? null : columnPairs(rows.map(row => [source.readCell(row, index), source.readCell(row, comparison)]));
  return <details className="cs-profile">
    <summary><ChevronRight size={15} aria-hidden />값 특성{source.columns.length > 1 && " 및 열 관계"}</summary>
    <div className="cs-graphs">
      <section aria-label="값 유형"><h3>값 유형</h3><Bars groups={stats.types} /></section>
      {!!stats.patterns.length && <section aria-label="문자열 패턴"><h3>문자열 패턴</h3><Bars groups={stats.patterns} /></section>}
    </div>
    <p className="cs-hint">첫 출현을 제외한 중복 값 {stats.repeated}개 · 공백만 있는 문자열 {stats.whitespace}개</p>
    {stats.outliers !== null && <p className="cs-hint">이상치 후보 {stats.outliers}개 · 1사분위수 아래 또는 3사분위수 위로 사분위 범위의 1.5배를 벗어난 숫자입니다.</p>}
    {source.columns.length > 1 && <div className="cs-controls cs-compare">
      <label>비교할 열
        <select value={comparison} onChange={event => setComparison(Number(event.target.value))}>
          <option value="-1">열을 선택하세요</option>
          {source.columns.map((_, i) => i === index ? null : <option value={i} key={i}>{columnLabel(source.columns, i)}</option>)}
        </select>
      </label>
      {pairs && <p role="status">{pairs.used ? <>
        <strong>{pairs.severalTargets ? (pairs.severalSources ? "다대다" : "일대다") : (pairs.severalSources ? "다대일" : "일대일")}</strong>
        {" · "}{pairs.used}행에서 서로 다른 값 조합 {pairs.distinct}개를 확인했습니다.
      </> : "비교할 값이 없습니다."}
      {!!pairs.skipped && " NULL 또는 확인할 수 없는 값이 있는 " + pairs.skipped + "행을 제외했습니다."}</p>}
    </div>}
  </details>;
}
