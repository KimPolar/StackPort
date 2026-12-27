import type { ReactNode } from "react";
import type { ChartKit } from "./biChartKit";
import { linearScale } from "./biChartGeometry";
import { coordinateScale } from "./biCoordinateGeometry";

function histogramChart(kit: ChartKit) {
  const { points, frame, mark, theme, accent, labels, active, opacity, numberText, fit } = kit;
  const scale = linearScale(points.map(point => point.value));
  if (!scale) return kit.message("빈도 축을 표시할 수 없습니다.");
  const left = 62, right = 513, bottom = 223;
  const step = (right - left) / points.length;
  const y = (position: number) => bottom - position * 182;
  const edges = points.map(point => point.label.slice(1, point.label.indexOf(", ")));
  const last = points[points.length - 1].label;
  edges.push(last.slice(last.indexOf(", ") + 2, -1));
  // Place ticks on the bin edges, not at the centre of each bar. If
  // adjacent labels don't fit, keep only equally spaced major ticks.
  const every = Array.from({ length: points.length }, (_, i) => i + 1).find(interval =>
    points.length % interval === 0 && edges.every((edge, i) =>
      i % interval || fit(edge, Math.min(88, step * interval - 5), 12) === edge));
  return frame(<>
    <text x={left} y={16} fill={theme.muted} fontSize={12}>빈도 · {points.length}개 구간</text>
    {scale.ticks.map(tick => <g key={tick.value}>
      {(kit.grid !== false || tick.position === 0) && <line data-grid={tick.position !== 0 || undefined}
        x1={left} x2={right} y1={y(tick.position)} y2={y(tick.position)} stroke={tick.position ? theme.line : theme.axis} />}
      <text x={left - 9} y={y(tick.position) + 4} fontSize={12} textAnchor="end" fill={theme.muted}>
        {numberText(tick.value, 48, 12)}
      </text>
    </g>)}
    {points.map((point, i) => {
      const x = left + i * step, top = y(scale.positions[i]);
      return mark(point, <>
        <rect x={x} y={22} width={step} height={bottom - 22} fill={active(point) ? accent : "transparent"} fillOpacity={.12} />
        <rect x={x + .65} y={top} width={step - 1.3} height={bottom - top} opacity={opacity(point)} fill={accent} />
        {labels && <text x={x + step / 2} y={top - 8} fontWeight={600} fontSize={12} textAnchor="middle"
          stroke={theme.background} strokeWidth={3} paintOrder="stroke">{point.value}</text>}
        {!every && <text x={x + step / 2} y={245} fontSize={12} textAnchor="middle" fill={theme.muted}>#{i + 1}</text>}
      </>);
    })}
    {edges.map((edge, i) => <g key={i}>
      <line x1={left + step * i} x2={left + step * i} y1={bottom} y2={bottom + 5} stroke={theme.axis} />
      {every && i % every === 0 && <text x={left + step * i} y={245} textAnchor="middle" fontSize={12} fill={theme.muted}>
        {edge}
      </text>}
    </g>)}
    <text x={280} y={269} fontSize={12} textAnchor="middle" fill={theme.muted}>
      {points.length === 1 ? "같은 값을 한 구간에 표시" : every
        ? "왼쪽 경계 포함 · 마지막 구간은 양쪽 경계 포함" : "정확한 구간 경계는 데이터 검증에서 확인하세요."}
    </text>
  </>);
}

export function distributionChart(kind: "box" | "range" | "histogram", kit: ChartKit): ReactNode {
  const { points, frame, mark, message, theme, accent, active, labels, opacity, fit, clean, numberText } = kit;
  if (!points.length) return message("표시할 숫자가 없습니다.");
  if (kind === "histogram") return histogramChart(kit);
  if (points.some(point => !point.box)) return message("분포를 계산할 수 없습니다.");
  const box = kind === "box";
  const values: string[] = [];
  const offsets = points.map(point => {
    const stats = point.box!;
    const start = values.length;
    values.push(stats.min, stats.max, point.value);
    if (box) values.push(stats.low, stats.q1, stats.median, stats.q3, stats.high, ...(stats.outlierValues ?? []));
    return start;
  });
  const scale = coordinateScale(values);
  if (!scale) return message("값의 정밀도 차이가 너무 커서 같은 축에 표시할 수 없습니다.");
  const left = 122, right = labels ? 457 : 512, top = 42, bottom = 235;
  const step = (bottom - top) / points.length;
  const height = Math.min(34, step * .61);
  const x = (fraction: number) => left + fraction * (right - left);
  const width = (right - left) / 4 - 6;
  const tickLabels = scale.ticks.map(tick => numberText(tick.value, width, 12));
  const relative = new Set(tickLabels).size < tickLabels.length;
  return frame(<>
    {kit.legend !== "hidden" && <g data-legend="top" fontSize={12} fill={theme.muted}>
      {box ? <>
        <rect x={16} y={21} width={16} height={10} fill={accent} fillOpacity={.28} stroke={accent} />
        <text x={39} y={30}>사분위 범위</text>
        <line x1={122} x2={122} y1={19} y2={33} stroke={theme.ink} strokeWidth={2.5} />
        <text x={131} y={30}>중앙값</text>
        <circle cx={251} cy={26} r={3} stroke={accent} fill={theme.background} strokeWidth={1.4} />
        <text x={261} y={30}>이상치</text>
      </> : <>
        <line x1={16} x2={35} y1={26} y2={26} stroke={accent} strokeWidth={2} />
        <circle cx={16} cy={26} r={3} fill={accent} /><circle cx={35} cy={26} r={3} fill={accent} />
        <text x={43} y={30}>최솟값 – 최댓값</text>
      </>}
      <path d="M192 21 l5 5 -5 5 -5 -5 Z" fill={theme.background} stroke={theme.ink} strokeWidth={1.6} />
      <text x={202} y={30}>평균</text>
    </g>}
    {labels && <text x={548} y={30} textAnchor="end" fontSize={12} fill={theme.muted}>평균</text>}
    {kit.grid === false && <line x1={left} x2={right} y1={bottom} y2={bottom} stroke={theme.axis} />}
    {scale.ticks.map((tick, i) => <g key={tick.value}>
      {(kit.grid !== false || tick.value === "0") && <line data-grid={tick.value !== "0" || undefined}
        x1={x(tick.position)} x2={x(tick.position)} y1={top} y2={bottom} stroke={tick.value === "0" ? theme.axis : theme.line} />}
      {kit.grid === false && <line x1={x(tick.position)} x2={x(tick.position)} y1={bottom} y2={bottom + 4} stroke={theme.axis} />}
      <text x={x(tick.position)} y={254} textAnchor="middle" fontSize={12} fill={theme.muted}>
        {relative ? "+" + numberText(tick.delta, width - 9, 12) : tickLabels[i]}<title>{tick.value}</title>
      </text>
    </g>)}
    {relative && <text x={left} y={273} fontSize={12} fill={theme.muted}>
      기준값 {numberText(scale.ticks[0].value, 367, 12)}<title>{scale.ticks[0].value}</title>
    </text>}
    {points.map((point, i) => {
      const stats = point.box!;
      const y = top + step * (i + .5);
      const start = offsets[i];
      const [min, max, mean, low, q1, median, q3, high] = scale.positions.slice(start, start + (box ? 8 : 3)).map(x);
      const detail = " · 평균 · 최솟값 " + stats.min + " · 최댓값 " + stats.max
        + (box ? " · Q1 " + stats.q1 + " · 중앙값 " + stats.median + " · Q3 " + stats.q3
          + " · 수염 " + stats.low + " ~ " + stats.high + " · 이상치 " + stats.outliers + "개" : "")
        + (kit.tooltip === "rows" ? "" : " · " + point.rows.length + "행");
      return mark(point, <>
        <rect x={6} y={y - step / 2} width={547} height={step} rx={4} fill={active(point) ? accent : "transparent"} fillOpacity={.1} />
        <text x={left - 11} y={y + 4} textAnchor="end" fontWeight={active(point) ? 700 : 400}>{fit(clean(point.label), 102)}</text>
        <g opacity={opacity(point)}>
          {box ? <>
            <path d={"M" + low + " " + y + "H" + q1 + " M" + q3 + " " + y + "H" + high} stroke={accent} strokeWidth={1.6} />
            {[low, high].map((at, j) => <line key={j} x1={at} x2={at} y1={y - height * .33} y2={y + height * .33}
              stroke={accent} strokeWidth={1.8} />)}
            <rect x={q1} y={y - height / 2} width={q3 - q1} height={height} rx={2}
              stroke={accent} strokeWidth={1.6} fill={accent} fillOpacity={.26} />
            <line x1={median} x2={median} y1={y - height / 2} y2={y + height / 2} stroke={theme.ink} strokeWidth={2.5} />
            {stats.outlierValues?.map((value, j) => <circle key={j} cx={x(scale.positions[start + 8 + j])} cy={y}
              r={2.8} fill={theme.background} stroke={accent} strokeWidth={1.5}
              data-outlier={kit.tooltip === "off" ? undefined : value} />)}
          </> : <>
            <line x1={min} x2={max} y1={y} y2={y} stroke={accent} strokeWidth={3} />
            {[min, max].map((at, j) => <circle key={j} cx={at} cy={y} r={4.5} fill={accent} />)}
          </>}
          <path d={"M" + mean + " " + (y - 5) + " l5 5 -5 5 -5 -5 Z"} fill={theme.background} stroke={theme.ink} strokeWidth={1.7} />
        </g>
        {labels && <text x={548} y={y + 4} textAnchor="end" fontWeight={600}>{numberText(point.value, 82, 13, point.approximate)}</text>}
      </>, detail);
    })}
  </>);
}
