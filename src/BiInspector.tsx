import { useState, type ReactNode } from "react";
import { ArrowLeft, ArrowRight, ChevronRight, Trash2, X } from "lucide-react";
import { Dialog } from "./Dialog";
import { type AggregateResult, type DataSet, type Rollup } from "./biAggregate";
import { columnName, type BiSnapshot } from "./biData";
import { changeAppearance, chartFamilies, hasGrid, hasLegend, kinds, movableLegend, paired, statistical,
  type ChartAppearance, type ChartKind, type ChartGrouping } from "./biKinds";
import { numericField, type CalculatedField } from "./biFields";

export { kinds };
export const rollups: Record<Rollup, string> = {
  count: "행 수", sum: "합계", mean: "평균", min: "최솟값", max: "최댓값", distinct: "고유값 수",
};
export type ChartSpec = ChartGrouping & ChartAppearance & {
  id: number; title: string; color: string; unit: string; labels: boolean;
};
export type Report = { chart: ChartSpec; summary: AggregateResult; title: string; subtitle: string };
export const scopes = { page: "현재 페이지", selected: "선택한 행", dataset: "전체 조회" };

export function chartSettings(data: DataSet, chart: ChartSpec) {
  const dimension = chart.dimension === null ? "" : columnName(data, chart.dimension) + "별 ";
  const metric = chart.measure === null ? "" : columnName(data, chart.measure) + " ";
  if (statistical(chart.kind)) return dimension + metric + kinds[chart.kind];
  if (chart.axis !== undefined && chart.dimension !== null) {
    const axes = columnName(data, chart.dimension) + " × " + columnName(data, chart.axis);
    return axes + " · " + (chart.kind === "scatter" ? kinds.scatter : metric + rollups[chart.rollup]);
  }
  return dimension + metric + rollups[chart.rollup];
}

export function groupHeading(data: DataSet, chart: ChartSpec) {
  if (chart.kind === "histogram" && chart.measure !== null) return columnName(data, chart.measure) + " 구간";
  if (chart.dimension === null) return "전체";
  return columnName(data, chart.dimension) + (chart.axis !== undefined ? " × " + columnName(data, chart.axis) : "");
}

const notes: Partial<Record<ChartKind, string>> = {
  pareto: "큰 값부터 정렬합니다. 선은 표시한 그룹의 누적 비율입니다.",
  waterfall: "표시한 그룹을 순서대로 더하고 뺀 결과입니다.",
  funnel: "첫 단계의 값을 기준으로 각 단계의 비율을 표시합니다.",
  radar: "값이 0 이상인 그룹 3개 이상이 필요합니다.",
  box: "상자는 제1~제3사분위수, 수염은 사분위 범위의 1.5배 안에 있는 최외곽 값입니다.",
  range: "각 그룹의 최솟값과 최댓값, 평균을 표시합니다.",
  histogram: "같은 폭의 구간으로 나누고 마지막 구간에만 오른쪽 경계를 포함합니다.",
  scatter: "같은 좌표의 행을 한 점으로 묶습니다. 최대 500개 좌표를 표시합니다.",
  bubble: "면적은 행 수 또는 측정값 합계에 비례합니다. 최대 500개 좌표를 표시합니다.",
  map: "경도 −180~180, 위도 −90~90 범위에서 최대 500개 좌표를 표시합니다.",
  heatmap: "두 열의 조합별로 집계합니다. 조회 순서로 각 축에 표시할 값을 고릅니다.",
};

export function BiInspector({ data, chart, update, remove, close, fields: calculations, children }: {
  children?: ReactNode;
  fields: CalculatedField[];
  data: DataSet; chart: ChartSpec; update: (patch: Partial<ChartSpec>) => void; remove?: () => void; close: () => void;
}) {
  const sourceCount = data.columns.length - calculations.length;
  const numeric = data.columns.map((_, i) => i >= sourceCount ? numericField(calculations[i - sourceCount])
    : data.rows.some(row => row[i].kind === "number"));
  const fields = data.columns.map((_, i) => i);
  const numbers = fields.filter(i => numeric[i]);
  const pair = paired(chart.kind);
  const fixed = statistical(chart.kind);
  const coords = pair && chart.kind !== "heatmap";
  const histogram = chart.kind === "histogram";
  function allowed(kind: ChartKind) {
    if (statistical(kind)) return numbers.length > 0;
    if (kind === "heatmap") return fields.length >= 2;
    return !paired(kind) || numbers.length >= 2;
  }
  function changeKind(kind: ChartKind) {
    if (!allowed(kind)) return;
    const appearance = changeAppearance(kind, chart);
    const group = pair || histogram ? fields.find(i => !numeric[i]) ?? null : chart.dimension;
    const measure = chart.measure !== null && numeric[chart.measure] ? chart.measure : numbers.at(-1) ?? null;
    if (paired(kind)) {
      const heat = kind === "heatmap";
      const fieldsForAxis = heat ? fields : numbers;
      const position = (pattern: RegExp) => kind === "map" ? numbers.find(i => pattern.test(data.columns[i])) : undefined;
      const lat = position(/^(lat|latitude|위도)$/i);
      const x = position(/^(lon|lng|longitude|경도)$/i)
        ?? (pair && chart.dimension !== null && fieldsForAxis.includes(chart.dimension) && chart.dimension !== lat
          ? chart.dimension : fieldsForAxis.find(i => i !== lat)!);
      const y = lat ?? (chart.axis !== undefined && fieldsForAxis.includes(chart.axis) && chart.axis !== x
        ? chart.axis : fieldsForAxis.find(i => i !== x)!);
      update({ kind, ...appearance, dimension: x, axis: y, sort: "source", measure: null, rollup: "count", unit: "" });
    } else if (statistical(kind)) {
      update({ kind, ...appearance, dimension: kind === "histogram" ? null : group, axis: undefined, measure,
        rollup: kind === "histogram" ? "count" : "mean", sort: "source", unit: histogram || kind === "histogram" ? "" : chart.unit });
    } else {
      update({ kind, ...appearance, dimension: group, axis: undefined,
        ...(pair || fixed ? { measure, rollup: measure === null ? "count" : "sum" } : {}),
        sort: kind === "pareto" ? "desc" : ["funnel", "waterfall", "radar"].includes(kind) ? "source" : chart.sort });
    }
  }
  function changeRollup(rollup: Rollup) {
    if (rollup === "count") return update({ rollup, measure: null });
    if (rollup === "distinct") return update({ rollup, measure: chart.measure ?? 0 });
    const measure = chart.measure !== null && numeric[chart.measure] ? chart.measure : numeric.indexOf(true);
    if (measure >= 0) update({ rollup, measure });
  }
  function columns(numbersOnly: boolean) {
    return data.columns.map((_, i) => <option key={i} value={i} disabled={numbersOnly && !numeric[i]}>{columnName(data, i)}</option>);
  }
  return <section className="bi-inspector" aria-label="차트 설정">
    <div className="bi-inline">
      <strong>차트 설정</strong>
      <button type="button" className="icon-button" onClick={close} aria-label="설정 닫기"><X size={15} /></button>
    </div>
    <label>제목<input type="text" maxLength={60} value={chart.title} placeholder={chartSettings(data, chart)}
      onChange={event => update({ title: event.target.value })} /></label>
    <label>차트 종류<select value={chart.kind} onChange={event => changeKind(event.target.value as ChartKind)}>
      {chartFamilies.map(([name, items]) => <optgroup label={name} key={name}>
        {items.map(kind => <option key={kind} value={kind} disabled={!allowed(kind)}>{kinds[kind]}</option>)}
      </optgroup>)}
    </select></label>
    {pair ? <div className="bi-inline">
      <label>{chart.kind === "map" ? "경도" : "가로축"}<select value={chart.dimension!} onChange={event => {
        const x = Number(event.target.value);
        update({ dimension: x, axis: x === chart.axis ? chart.dimension! : chart.axis });
      }}>{columns(coords)}</select></label>
      <label>{chart.kind === "map" ? "위도" : "세로축"}<select value={chart.axis} onChange={event => {
        const y = Number(event.target.value);
        update({ axis: y, dimension: y === chart.dimension ? chart.axis! : chart.dimension });
      }}>{columns(coords)}</select></label>
    </div> : !histogram && <label>그룹 기준<select value={chart.dimension ?? ""} onChange={event => update({ dimension: indexOfOption(event.target.value) })}>
      <option value="">그룹 없이 전체</option>{columns(false)}
    </select></label>}
    {fixed ? <label>측정값<select value={chart.measure!} onChange={event => update({ measure: Number(event.target.value) })}>
      {columns(true)}
    </select></label> : chart.kind !== "scatter" && <div className="bi-inline">
      <label>집계 방식<select value={chart.rollup} onChange={event => changeRollup(event.target.value as Rollup)}>
        {Object.entries(rollups).filter(([rollup]) => !coords || rollup === "count" || rollup === "sum").map(([rollup, name]) => <option key={rollup} value={rollup}
          disabled={rollup !== "count" && rollup !== "distinct" && !numeric.includes(true)}>{name}</option>)}
      </select></label>
      <label>측정값<select value={chart.measure ?? ""} disabled={chart.rollup === "count"}
        onChange={event => update({ measure: indexOfOption(event.target.value) })}>
        {chart.rollup === "count" ? <option value="">전체 행</option> : columns(chart.rollup !== "distinct")}
      </select></label>
    </div>}
    {!coords && <div className="bi-inline">
      {!histogram && chart.kind !== "heatmap" && <label>정렬<select value={chart.sort} disabled={chart.kind === "pareto"} onChange={event => update({ sort: event.target.value as ChartSpec["sort"] })}>
        <option value="source">조회 순서</option><option value="label">이름순</option>
        <option value="desc">큰 값부터</option><option value="asc">작은 값부터</option>
      </select></label>}
      <label>{histogram ? "구간 수" : pair ? "축별 표시 개수" : "표시 그룹"}<select value={chart.limit} onChange={event => update({ limit: Number(event.target.value) })}>
        {[3, 5, 8, 10, 12].map(n => <option key={n} value={n}>{n}개까지</option>)}
      </select></label>
    </div>}
    {notes[chart.kind] && <p className="bi-explanation">{notes[chart.kind]}</p>}
    {chart.rollup === "sum" && chart.measure !== null && calculations[chart.measure - sourceCount]?.kind === "window" &&
      <p className="bi-explanation" role="status">그룹 집계값이 행마다 반복됩니다. 같은 그룹에서 한 번만 사용하려면 최댓값을 선택하세요.</p>}
    <div className="bi-inline">
      <label>단위<input value={histogram ? "행" : chart.unit} disabled={histogram} maxLength={12} placeholder="예) 원" onChange={event => update({ unit: event.target.value })} /></label>
      <label>기준 색상<input type="color" value={chart.color} onChange={event => update({ color: event.target.value })} /></label>
    </div>
    <div className="bi-inline bi-appearance">
      {hasLegend(chart.kind) && <label>범례<select value={chart.legend ?? "default"}
        onChange={event => update({ legend: event.target.value === "default" ? undefined : event.target.value as ChartSpec["legend"] })}>
        <option value="default">{movableLegend(chart.kind) ? "오른쪽" : "표시"}</option>
        {movableLegend(chart.kind) && <option value="left">왼쪽</option>}
        <option value="hidden">숨기기</option>
      </select></label>}
      <label>툴팁<select value={chart.tooltip ?? "default"}
        onChange={event => update({ tooltip: event.target.value === "default" ? undefined : event.target.value as ChartSpec["tooltip"] })}>
        <option value="default">기본 정보</option>
        <option value="rows">행 수 포함</option>
        <option value="off">표시 안 함</option>
      </select></label>
    </div>
    <div className="bi-display-switches">
      <label className="bi-check"><input type="checkbox" checked={chart.labels}
        onChange={event => update({ labels: event.target.checked })} />값 레이블 표시</label>
      {hasGrid(chart.kind) && <label className="bi-check"><input type="checkbox" checked={chart.grid !== false}
        onChange={event => update({ grid: event.target.checked ? undefined : false })} />격자선 표시</label>}
    </div>
    {children}
    <div className="bi-inline">
      <button type="button" disabled={!remove} className="secondary small" onClick={remove}><Trash2 size={13} /> 차트 삭제</button>
      <button type="button" className="primary small" onClick={close}>완료</button>
    </div>
  </section>;
}

const indexOfOption = (value: string) => value === "" ? null : Number(value);

export function BiDiagnostics({ data, report, count, initial, origin, filterNames, close }: {
  data: BiSnapshot; report: Report; count: number; initial?: string; origin: string; filterNames: string; close: () => void;
}) {
  const [key, select] = useState(initial);
  const [page, setPage] = useState(0);
  const { title, chart, summary } = report;
  const group = summary.groups.find(point => point.key === key) ?? summary.groups.find(point => point.rows.length);
  const offset = page * 50;
  const dimension = groupHeading(data, chart);
  return <Dialog title="데이터 검증" className="bi-diagnostics" busy={false} onClose={close}>
    <div className="bi-review">
      <h3>{title}</h3>
      <p>{new Date(data.captured).toLocaleString("ko-KR")} · {Intl.DateTimeFormat().resolvedOptions().timeZone} · {scopes[data.scope]} {data.rows.length}행{origin && " · " + origin}</p>
      <p>공통 필터 {filterNames || "없음"} · 필터 결과 {count}행 · 집계에 사용 {summary.used}행 · 제외 {summary.skipped}행</p>
      <p>{chartSettings(data, chart)} · 전체 집계값 <strong>{summary.approximate && "≈ "}{summary.total ?? "없음"}</strong>
        {" · "}총 {summary.totalGroups}개 그룹 중 {summary.groups.length}개 표시</p>
      <p>잘린 값, 바이너리, 변환 손실이 있는 값은 사용할 수 없습니다. 숫자 집계에는 숫자만 사용하고, 고유값 수는 NULL을 제외합니다.</p>
      {notes[chart.kind] && <p>{notes[chart.kind]}</p>}
      <div className="bi-table">
        <table aria-label="집계 결과"><thead><tr><th>{dimension}</th><th>{rollups[chart.rollup]}</th><th>사용한 행</th></tr></thead>
          <tbody>{summary.groups.map(point => <tr key={point.key} data-selected={group === point}>
            <td><button type="button" aria-pressed={group === point} onClick={() => { select(point.key); setPage(0); }}>
              <ChevronRight size={13} aria-hidden />{point.label}</button></td>
            <td>{point.approximate && "≈ "}{point.value}</td><td>{point.rows.length}</td>
          </tr>)}</tbody></table>
      </div>
      {group && !group.rows.length && <p role="status">{group.label} · 원본 0행</p>}
      {group && group.rows.length > 0 && <>
        {group.box && <p>최솟값 {group.box.min} · 제1사분위수 {group.box.q1} · 중앙값 {group.box.median} · 제3사분위수 {group.box.q3} · 최댓값 {group.box.max}
          <br />아래 수염 {group.box.low} · 위 수염 {group.box.high} · 이상치 {group.box.outliers}개</p>}
        <div className="bi-inline"><strong>{group.label} · 원본 {group.rows.length}행</strong>
          <button type="button" className="icon-button" aria-label="이전 원본 행" disabled={!page} onClick={() => setPage(page - 1)}><ArrowLeft size={15} /></button>
          <span>{offset + 1}–{Math.min(offset + 50, group.rows.length)}</span>
          <button type="button" className="icon-button" aria-label="다음 원본 행" disabled={offset + 50 >= group.rows.length} onClick={() => setPage(page + 1)}><ArrowRight size={15} /></button>
        </div>
        <div className="bi-table">
          <table aria-label="집계 원본 행"><thead><tr><th>순번</th>{data.columns.map((_, i) => <th key={i}>{columnName(data, i)}</th>)}</tr></thead>
            <tbody>{group.rows.slice(offset, offset + 50).map(i => <tr key={i}><th>{data.rowNumbers[i]}</th>
              {data.rows[i].map((cell, j) => <td key={j}>{cell.kind === "null" ? <em>NULL</em>
                : cell.kind === "unavailable" ? <em>분석 제외</em> : cell.value === "" ? <em>빈 문자열</em>
                : cell.kind === "number" && cell.rounded ? "≈" + cell.value : cell.value}</td>)}
            </tr>)}</tbody></table>
        </div>
      </>}
    </div>
  </Dialog>;
}
