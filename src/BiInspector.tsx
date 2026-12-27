import { useState } from "react";
import { ArrowLeft, ArrowRight, ChevronRight, Trash2, X } from "lucide-react";
import { Dialog } from "./Dialog";
import { type AggregateResult, type DataSet, type Grouping, type Rollup } from "./biAggregate";
import { columnName, type BiSnapshot } from "./biData";
import type { ChartKind } from "./BiChart";

export const kinds: Record<ChartKind, string> = {
  bar: "세로 막대", horizontal: "가로 막대", line: "선", area: "영역", pie: "원형", donut: "도넛", lollipop: "롤리팝", kpi: "KPI",
};
export const rollups: Record<Rollup, string> = {
  count: "행 수", sum: "합계", mean: "평균", min: "최솟값", max: "최댓값", distinct: "고유값 수",
};
export type ChartSpec = Grouping & {
  id: number; title: string; kind: ChartKind; color: string; unit: string; labels: boolean;
};
export type Report = { chart: ChartSpec; summary: AggregateResult; title: string; subtitle: string };
export const scopes = { page: "현재 페이지", selected: "선택한 행", dataset: "전체 조회" };

export function chartSettings(data: DataSet, chart: ChartSpec) {
  const dimension = chart.dimension === null ? "" : columnName(data, chart.dimension) + "별 ";
  const metric = chart.measure === null ? "" : columnName(data, chart.measure) + " ";
  return dimension + metric + rollups[chart.rollup];
}

export function BiInspector({ data, chart, update, remove, close }: {
  data: DataSet; chart: ChartSpec; update: (patch: Partial<ChartSpec>) => void; remove?: () => void; close: () => void;
}) {
  const numeric = data.columns.map((_, i) => data.rows.some(row => row[i].kind === "number"));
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
    <label>차트 종류<select value={chart.kind} onChange={event => update({ kind: event.target.value as ChartKind })}>
      {Object.entries(kinds).map(([kind, name]) => <option key={kind} value={kind}>{name}</option>)}
    </select></label>
    <label>그룹 기준<select value={chart.dimension ?? ""} onChange={event => update({ dimension: indexOfOption(event.target.value) })}>
      <option value="">그룹 없이 전체</option>{columns(false)}
    </select></label>
    <div className="bi-inline">
      <label>집계 방식<select value={chart.rollup} onChange={event => changeRollup(event.target.value as Rollup)}>
        {Object.entries(rollups).map(([rollup, name]) => <option key={rollup} value={rollup}
          disabled={rollup !== "count" && rollup !== "distinct" && !numeric.includes(true)}>{name}</option>)}
      </select></label>
      <label>측정값<select value={chart.measure ?? ""} disabled={chart.rollup === "count"}
        onChange={event => update({ measure: indexOfOption(event.target.value) })}>
        {chart.rollup === "count" ? <option value="">전체 행</option> : columns(chart.rollup !== "distinct")}
      </select></label>
    </div>
    <div className="bi-inline">
      <label>정렬<select value={chart.sort} onChange={event => update({ sort: event.target.value as ChartSpec["sort"] })}>
        <option value="source">조회 순서</option><option value="label">이름순</option>
        <option value="desc">큰 값부터</option><option value="asc">작은 값부터</option>
      </select></label>
      <label>표시 그룹<select value={chart.limit} onChange={event => update({ limit: Number(event.target.value) })}>
        {[3, 5, 8, 10, 12].map(n => <option key={n} value={n}>{n}개까지</option>)}
      </select></label>
    </div>
    <div className="bi-inline">
      <label>단위<input value={chart.unit} maxLength={12} placeholder="예) 원" onChange={event => update({ unit: event.target.value })} /></label>
      <label>기준 색상<input type="color" value={chart.color} onChange={event => update({ color: event.target.value })} /></label>
    </div>
    <label className="bi-check"><input type="checkbox" checked={chart.labels}
      onChange={event => update({ labels: event.target.checked })} />값 레이블 표시</label>
    <div className="bi-inline">
      <button type="button" disabled={!remove} className="secondary small" onClick={remove}><Trash2 size={13} /> 차트 삭제</button>
      <button type="button" className="primary small" onClick={close}>완료</button>
    </div>
  </section>;
}

const indexOfOption = (value: string) => value === "" ? null : Number(value);

export function BiDiagnostics({ data, report, count, initial, filterNames, close }: {
  data: BiSnapshot; report: Report; count: number; initial?: string; filterNames: string; close: () => void;
}) {
  const [key, select] = useState(initial);
  const [page, setPage] = useState(0);
  const { title, chart, summary } = report;
  const group = summary.groups.find(point => point.key === key) ?? summary.groups[0];
  const offset = page * 50;
  const dimension = chart.dimension === null ? "전체" : columnName(data, chart.dimension);
  return <Dialog title="데이터 검증" className="bi-diagnostics" busy={false} onClose={close}>
    <div className="bi-review">
      <h3>{title}</h3>
      <p>{new Date(data.captured).toLocaleString("ko-KR")} · {Intl.DateTimeFormat().resolvedOptions().timeZone} · {scopes[data.scope]} {data.rows.length}행</p>
      <p>공통 필터 {filterNames || "없음"} · 필터 결과 {count}행 · 집계에 사용 {summary.used}행 · 제외 {summary.skipped}행</p>
      <p>{chartSettings(data, chart)} · 전체 집계값 <strong>{summary.approximate && "≈ "}{summary.total ?? "없음"}</strong>
        {" · "}총 {summary.totalGroups}개 그룹 중 {summary.groups.length}개 표시</p>
      <p>잘린 값, 바이너리, 변환 손실이 있는 값은 사용할 수 없습니다. 행 수는 모든 행을 세고, 숫자 집계는 숫자만 사용합니다. 고유값 수는 NULL을 제외합니다.</p>
      <div className="bi-table">
        <table aria-label="집계 결과"><thead><tr><th>{dimension}</th><th>{rollups[chart.rollup]}</th><th>사용한 행</th></tr></thead>
          <tbody>{summary.groups.map(point => <tr key={point.key} data-selected={group === point}>
            <td><button type="button" aria-pressed={group === point} onClick={() => { select(point.key); setPage(0); }}>
              <ChevronRight size={13} aria-hidden />{point.label}</button></td>
            <td>{point.approximate && "≈ "}{point.value}</td><td>{point.rows.length}</td>
          </tr>)}</tbody></table>
      </div>
      {group && <>
        <div className="bi-inline"><strong>{group.label} · 원본 {group.rows.length}행</strong>
          <button type="button" className="icon-button" aria-label="이전 원본 행" disabled={!page} onClick={() => setPage(page - 1)}><ArrowLeft size={15} /></button>
          <span>{offset + 1}–{Math.min(offset + 50, group.rows.length)}</span>
          <button type="button" className="icon-button" aria-label="다음 원본 행" disabled={offset + 50 >= group.rows.length} onClick={() => setPage(page + 1)}><ArrowRight size={15} /></button>
        </div>
        <div className="bi-table">
          <table aria-label="집계 원본 행"><thead><tr><th>순번</th>{data.columns.map((_, i) => <th key={i}>{columnName(data, i)}</th>)}</tr></thead>
            <tbody>{group.rows.slice(offset, offset + 50).map(i => <tr key={i}><th>{data.rowNumbers[i]}</th>
              {data.rows[i].map((cell, j) => <td key={j}>{cell.kind === "null" ? <em>NULL</em>
                : cell.kind === "unavailable" ? <em>분석 제외</em> : cell.value === "" ? <em>빈 문자열</em> : cell.value}</td>)}
            </tr>)}</tbody></table>
        </div>
      </>}
    </div>
  </Dialog>;
}
