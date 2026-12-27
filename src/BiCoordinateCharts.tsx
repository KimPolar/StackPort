import type { ReactNode } from "react";
import type { Point } from "./biAggregate";
import type { ChartKit } from "./biChartKit";
import { bubbleRadii, coordinateScale, heatScale, worldCoordinates } from "./biCoordinateGeometry";

type Kind = "scatter" | "bubble" | "map" | "heatmap";
type Marker = { point: Point; x: number; y: number; radius: number };

function markers(kit: ChartKit, symbols: Marker[]) {
  const { active, opacity, accent, theme, mark, numberText } = kit;
  // Selection must not move focused marks in the tab order.
  symbols.sort((a, b) => b.radius - a.radius);
  const occupied = symbols.map(({ x, y, radius }) => ({ x, y, w: Math.max(radius, 5), h: Math.max(radius, 5) }));
  const labels = [];
  if (kit.labels) for (const { point, x, y, radius } of [...symbols].reverse()) {
    if (symbols.length > 36 && !active(point)) continue;
    const value = numberText(point.value, 64, 12, point.approximate);
    if (!value) continue;
    const w = value.length * 4 + 2;
    const gap = Math.max(radius, 5) + 11;
    const cy = [y - gap, y + gap].find(at => at >= 28 && at <= 224 &&
      !occupied.some(box => Math.abs(x - box.x) < w + box.w && Math.abs(at - box.y) < 8 + box.h));
    if (cy === undefined) continue;
    occupied.push({ x, y: cy, w, h: 8 });
    labels.push(<text key={point.key} x={x} y={cy + 4} textAnchor="middle" opacity={opacity(point)}
      fontSize={12} fontWeight={600} stroke={theme.background} strokeWidth={3} paintOrder="stroke">{value}</text>);
  }
  return <>
    {symbols.map(({ point, x, y, radius }) => mark(point,
      <g opacity={opacity(point)}>
        <circle cx={x} cy={y} r={Math.max(6, radius)} fill="transparent" />
        <circle cx={x} cy={y} r={radius || 3.5} fill={radius ? accent : theme.background}
          fillOpacity={active(point) ? .96 : .65} stroke={accent} strokeWidth={Math.min(1.3, radius || 1)} />
      </g>))}
    <g pointerEvents="none" aria-hidden>
      {symbols.filter(({ point }) => active(point)).map(({ point, x, y, radius }) =>
        <circle key={point.key} cx={x} cy={y} r={Math.max(radius, 4) + 2.5}
          fill="none" stroke={theme.ink} strokeWidth={1.6} />)}
      {labels}
    </g>
  </>;
}

function axis(raw: string[], width: number, kit: ChartKit) {
  const scale = coordinateScale(raw);
  if (!scale) return null;
  const render = (value: string) => kit.numberText(value, width, 12);
  const absolute = scale.ticks.map(tick => render(tick.value));
  const offset = new Set(absolute).size < absolute.length;
  const ticks = scale.ticks.map((tick, i) => ({
    ...tick, label: offset ? render(tick.delta) : absolute[i],
  }));
  return { ticks, positions: scale.positions, suffix: offset ? " − 최솟값" : "" };
}

function cartesian(kit: ChartKit, xs: string[], ys: string[], radii: number[]) {
  const { points, theme, clean, fit, axisNames } = kit;
  const horizontal = axis(xs, 84, kit), vertical = axis(ys, 64, kit);
  if (!horizontal || !vertical) return kit.message("좌표 정밀도 차이가 너무 커서 축을 표시할 수 없습니다.");
  const x = (t: number) => 111 + t * 402;
  const y = (t: number) => 204 - t * 159;
  const xTitle = clean(axisNames?.x ?? "X"), yTitle = clean(axisNames?.y ?? "Y");
  return kit.frame(<>
    <g fontSize={12} fill={theme.muted}>
      {horizontal.ticks.map(tick => <g key={tick.value}>
        {(kit.grid !== false || tick.value === "0") && <line data-grid={tick.value !== "0" || undefined}
          x1={x(tick.position)} x2={x(tick.position)} y1={23} y2={227} stroke={tick.value === "0" ? theme.axis : theme.line} />}
        {kit.grid === false && <line x1={x(tick.position)} x2={x(tick.position)} y1={227} y2={231} stroke={theme.axis} />}
        <text x={x(tick.position)} y={245} textAnchor="middle">{tick.label}<title>{tick.value}</title></text>
      </g>)}
      {vertical.ticks.map(tick => <g key={tick.value}>
        {(kit.grid !== false || tick.value === "0") && <line data-grid={tick.value !== "0" || undefined}
          x1={91} x2={535} y1={y(tick.position)} y2={y(tick.position)} stroke={tick.value === "0" ? theme.axis : theme.line} />}
        {kit.grid === false && <line x1={87} x2={91} y1={y(tick.position)} y2={y(tick.position)} stroke={theme.axis} />}
        <text x={85} y={y(tick.position) + 4} textAnchor="end">{tick.label}<title>{tick.value}</title></text>
      </g>)}
      <path d="M91 23V227H535" stroke={theme.axis} fill="none" />
    </g>
    <g fontSize={12} textAnchor="middle" fontWeight={600}>
      <text x={313} y={267}>{fit(xTitle, 340, 12)}{horizontal.suffix}<title>{xTitle}</title></text>
      <text transform="translate(14 125) rotate(-90)">{fit(yTitle, 148, 12)}{vertical.suffix}<title>{yTitle}</title></text>
    </g>
    {markers(kit, points.map((point, i) => ({
      point, x: x(horizontal.positions[i]), y: y(vertical.positions[i]), radius: radii[i],
    })))}
  </>);
}

function mapChart(kit: ChartKit, xs: string[], ys: string[], radii: number[]) {
  const { worldPath, points, theme, dark, axisNames, clean, fit } = kit;
  const symbols: Marker[] = [];
  const zoom = 1.2;
  const left = 64, top = 30;
  for (const [i, point] of points.entries()) {
    const coordinate = worldCoordinates(xs[i], ys[i]);
    if (!coordinate) return kit.message("경도는 −180~180, 위도는 −90~90 사이여야 합니다.");
    symbols.push({ point, x: left + coordinate.x * zoom, y: top + coordinate.y * zoom, radius: radii[i] });
  }
  return kit.frame(<>
    <g transform="translate(64 30) scale(1.2)">
      <rect width={360} height={180} fill={dark ? "#182624" : "#f1f7fa"} />
      {worldPath && <path d={worldPath} fill={dark ? "#415754" : "#d2e1dd"} fillRule="evenodd"
        stroke={dark ? "#57726e" : "#b4c9c3"} strokeWidth={.45} />}
      {[-120, -60, 0, 60, 120].map(lon => <g key={lon}>
        <line x1={180 + lon} x2={180 + lon} y1={0} y2={180} stroke={theme.axis} strokeOpacity={.38} strokeWidth={.6} />
        <text x={180 + lon} y={194} textAnchor="middle" fontSize={9} fill={theme.muted}>
          {Math.abs(lon)}°{lon === 0 ? "" : lon > 0 ? "E" : "W"}
        </text>
      </g>)}
      {[-60, -30, 0, 30, 60].map(lat => <g key={lat}>
        <line x1={0} x2={360} y1={90 - lat} y2={90 - lat} stroke={theme.axis} strokeOpacity={.4} strokeWidth={lat ? .6 : 1} />
        <text x={-10} y={93 - lat} textAnchor="end" fontSize={9} fill={theme.muted}>
          {Math.abs(lat)}°{lat === 0 ? "" : lat > 0 ? "N" : "S"}
        </text>
      </g>)}
    </g>
    <text x={280} y={276} textAnchor="middle" fontSize={11}>
      경도 {fit(clean(axisNames?.x ?? "X"), 170, 11)} · 위도 {fit(clean(axisNames?.y ?? "Y"), 170, 11)}
    </text>
    {markers(kit, symbols)}
  </>);
}

function heatmap(kit: ChartKit, xs: string[], ys: string[]) {
  const { points, theme, axisNames, clean, fit, active, opacity, accent, labels, mark, numberText } = kit;
  const scale = heatScale(points.map(point => point.value));
  const columns = [...new Set(xs)], rows = [...new Set(ys)];
  if (columns.length > 12 || rows.length > 12 || !scale) return kit.message("히트맵의 각 축을 12개 값 이내로 줄이세요.");
  const width = 440 / columns.length, height = 190 / rows.length;
  const x = (column: number) => 105 + column * width, y = (row: number) => 45 + row * height;
  const fill = (t: number) => ({
    fill: t < 0 ? kit.tone(1) : t > 0 ? accent : theme.axis,
    fillOpacity: .12 + .78 * Math.abs(t),
  });
  const minimum = scale.low === "0" ? 0 : -1, maximum = scale.high === "0" ? 0 : 1;
  const names = [clean(axisNames?.x ?? "X"), clean(axisNames?.y ?? "Y")];
  return kit.frame(<>
    <g fontSize={12} fill={theme.muted}>
      <text x={14} y={32}>
        가로 {fit(names[0], 90, 12)} · 세로 {fit(names[1], 90, 12)}<title>{names.join(" · ")}</title>
      </text>
      {kit.legend !== "hidden" && <g data-legend="top">
        <text x={333} y={32} textAnchor="end">{numberText(scale.low, 65, 12)}<title>{scale.low}</title></text>
        {Array.from({ length: 33 }, (_, i) =>
          <rect key={i} x={341 + 4 * i} y={23} width={4} height={10} {...fill(minimum + i / 32 * (maximum - minimum))} />)}
        <text x={480} y={32}>{numberText(scale.high, 68, 12)}<title>{scale.high}</title></text>
      </g>}
      {columns.map((label, i) => <text key={i} x={x(i + .5)} y={255} textAnchor="middle">
        {fit(clean(label), width - 5, 12)}<title>{clean(label)}</title>
      </text>)}
      {rows.map((label, i) => <text key={i} x={97} y={y(i + .5) + 4} textAnchor="end">
        {fit(clean(label), 89, 12)}<title>{clean(label)}</title>
      </text>)}
    </g>
    {points.map((point, i) => {
      const left = x(columns.indexOf(xs[i])), top = y(rows.indexOf(ys[i]));
      return mark(point, <g opacity={opacity(point)}>
        <rect x={left + 1} y={top + 1} width={width - 2} height={height - 2} rx={3}
          {...fill(scale.intensities[i])} stroke={active(point) ? theme.ink : "none"} strokeWidth={2} />
        {labels && <text x={left + width / 2} y={top + height / 2 + 4} textAnchor="middle" fontSize={12}
          paintOrder="stroke" stroke={theme.background} strokeWidth={3} fontWeight={600}>
          {numberText(point.value, width - 6, 12, point.approximate)}
        </text>}
      </g>);
    })}
  </>);
}

export function coordinateChart(kind: Kind, kit: ChartKit): ReactNode {
  if (!kit.points.length) return kit.message("표시할 데이터가 없습니다.");
  const xs = kit.points.map(point => point.x ?? ""), ys = kit.points.map(point => point.y ?? "");
  if (kind === "heatmap") return heatmap(kit, xs, ys);
  const radii = kind === "scatter" ? xs.map(() => xs.length > 100 ? 3 : 5.5)
    : bubbleRadii(kit.points.map(point => point.value), kind === "map" ? 10 : xs.length > 100 ? 11 : 19);
  if (!radii) return kit.message("원의 크기에는 음수가 없는, 구분 가능한 값이 필요합니다.");
  return kind === "map" ? mapChart(kit, xs, ys, radii) : cartesian(kit, xs, ys, radii);
}
