import type { ReactNode } from "react";
import type { ChartKit } from "./biChartKit";
import { linearScale, pieFractions } from "./biChartGeometry";
import { funnelStages, paretoSteps, radarAxes, treemapLayout, waterfallSteps } from "./biCategoryGeometry";

type Kind = "treemap" | "table" | "funnel" | "pareto" | "waterfall" | "radar";
const positive = "음수가 없고 합계가 양수인 값으로 표시할 수 있습니다.";
const precision = "값의 정밀도 차이가 너무 커서 같은 축에 표시할 수 없습니다.";

export function categoryChart(kind: Kind, kit: ChartKit): ReactNode {
  const raw = kit.points.map(point => point.value);
  if (kind === "table") return table(kit, raw);
  if (kind === "waterfall") return waterfall(kit, raw);
  if (raw.some(value => value.startsWith("-"))) return kit.message("음수가 있는 그룹은 이 차트로 표시할 수 없습니다.");
  if (kind === "radar") return radar(kit, raw);
  if (raw.every(value => value === "0")) return kit.message(positive);
  if (kind === "treemap") return treemap(kit, raw);
  if (kind === "funnel") return funnel(kit, raw);
  return pareto(kit, raw);
}

function table(kit: ChartKit, raw: string[]) {
  const { frame, points, mark, labels, active, clean, fit, numberText, theme, accent } = kit;
  const parts = labels && pieFractions(raw);
  const step = Math.min(44, 220 / points.length);
  const valueX = parts ? 337 : 420;
  const countX = parts ? 418 : 531;
  return frame(<>
    <rect x={14} y={22} width={532} height={26} rx={4} fill={theme.ink} fillOpacity={.055} />
    <g fontWeight={600} fill={theme.muted} textAnchor="end" fontSize={12}>
      <text x={27} y={39} textAnchor="start">그룹</text>
      <text x={valueX} y={39}>집계값</text>
      <text x={countX} y={39}>사용한 행</text>
      {parts && <text x={531} y={39}>표시 비중</text>}
    </g>
    {points.map((point, i) => {
      const y = 48 + i * step, baseline = y + step / 2 + 4;
      const part = parts && parts[i];
      const count = point.rows.length.toLocaleString("ko-KR");
      return mark(point, <>
        <rect x={14} y={y} width={532} height={step} fill={active(point) ? accent : "transparent"} fillOpacity={.14} />
        <path d={"M14 " + (y + step) + "h532"} stroke={theme.line} />
        {active(point) && <rect x={14} y={y + 2} width={3} height={step - 4} rx={1} fill={accent} />}
        <text x={27} y={baseline} fontWeight={active(point) ? 700 : 400}>{fit(clean(point.label), valueX - 202)}</text>
        <text x={valueX} y={baseline} textAnchor="end" fontWeight={600}>{numberText(point.value, 164, 13, point.approximate)}</text>
        <text x={countX} y={baseline} textAnchor="end" fill={theme.muted}>{count}</text>
        {part && <>
          <rect x={434} y={baseline - 7} width={36} height={6} rx={2} fill={theme.line} />
          <rect x={434} y={baseline - 7} width={36 * (part.end - part.start)} height={6} rx={2} fill={accent} />
          <text x={531} y={baseline} textAnchor="end" fontSize={12}>{part.percent}</text>
        </>}
      </>, (kit.tooltip === "rows" ? "" : " · " + count + "행") + (part ? " · " + part.percent : ""));
    })}
  </>);
}

function treemap(kit: ChartKit, raw: string[]) {
  const { frame, points, mark, labels, active, opacity, clean, fit, numberText, theme, tone } = kit;
  const hidden = kit.legend === "hidden", left = kit.legend === "left";
  const bounds = { x: left ? 258 : 15, y: 23, width: hidden ? 530 : 287, height: 241 };
  let layout = treemapLayout(raw, bounds);
  if (!layout) return kit.message(precision);
  // With no legend, zero-area groups and tiny tiles need a direct, clickable
  // label of their own. Reserve rows below the map without inflating areas.
  let small: number[] = [];
  if (hidden) {
    for (let rows = 0; ; rows++) {
      small = layout.flatMap(({ width, height }, i) => width < 52 || height < 26 ? [i] : []);
      if (small.length <= rows * 4) break;
      bounds.height -= 26;
      layout = treemapLayout(raw, bounds);
      if (!layout) return kit.message(precision);
    }
  }
  const cells = layout;
  const step = Math.min(37, 239 / points.length);
  return frame(points.map((point, i) => {
    const { x, y, width, height, percent } = cells[i];
    const color = tone(i);
    const row = 144 + (i - (points.length - 1) / 2) * step;
    const large = width > 57 && height > 48;
    const name = clean(point.label);
    const index = small.indexOf(i);
    return mark(point, <>
      {width > 0 && height > 0 && <g opacity={opacity(point)}>
        <rect x={x} y={y} width={width} height={height} fill={color}
          fillOpacity={active(point) ? .48 : .28} stroke={theme.background} strokeWidth={2} />
        {index < 0 && width >= 32 && height >= 24 && <>
          <rect x={x + 5} y={y + 6} width={3} height={height - 12} rx={1} fill={color} />
          <text x={x + width / 2 + 3} y={y + height / 2 + (labels && large ? -5 : 4)}
            textAnchor="middle" fontWeight={650}>{fit(name, width - 22)}</text>
          {labels && large && <text x={x + width / 2 + 3} y={y + height / 2 + 14} textAnchor="middle" fontSize={12}>
            {numberText(point.value, width - 18, 12, point.approximate)}
          </text>}
        </>}
      </g>}
      {index >= 0 && <g transform={"translate(" + (15 + index % 4 * 133) + "," + (bounds.height + 27 + Math.floor(index / 4) * 26) + ")"}>
        <rect width={130} height={22} rx={3} fill={color} fillOpacity={active(point) ? .36 : .1} />
        <rect x={4} y={4} width={3} height={14} fill={color} opacity={opacity(point)} />
        <text x={12} y={15} fontSize={12}>{fit(name, labels ? 54 : 112, 12)}</text>
        {labels && <text x={125} y={15} fontSize={12} textAnchor="end" fontWeight={600}>
          {numberText(point.value, 54, 12, point.approximate)}
        </text>}
      </g>}
      {!hidden && <g data-legend={left ? "left" : "right"} transform={"translate(" + (left ? 8 : 311) + "," + row + ")"}>
        <rect y={-step / 2} width={241} height={step} rx={4} fill={active(point) ? color : "transparent"} fillOpacity={.14} />
        <rect x={8} y={-5} width={10} height={10} rx={2} fill={color} opacity={opacity(point)} />
        <text x={25} y={4} fontWeight={active(point) ? 700 : 400}>{fit(name, labels ? 72 : 147)}</text>
        {labels && <text x={174} y={4} textAnchor="end" fontWeight={600} fontSize={12}>
          {numberText(point.value, 73, 12, point.approximate)}
        </text>}
        <text x={234} y={4} textAnchor="end" fontSize={12} fill={theme.muted}>{percent}</text>
      </g>}
    </>, " · 표시 비중 " + percent);
  }));
}

function funnel(kit: ChartKit, raw: string[]) {
  const { frame, points, mark, labels, active, opacity, clean, fit, numberText, theme, accent } = kit;
  const stages = funnelStages(raw);
  if (!stages) return kit.message(precision);
  const step = Math.min(57, 221 / stages.length), gap = step * .24;
  const middle = labels ? 243 : 288, half = labels ? 118 : 163;
  return frame(<>
    <g fill={theme.muted} fontWeight={600} fontSize={12} textAnchor="end">
      <text x={17} y={35} textAnchor="start">단계</text>
      {labels && <text x={454} y={35}>집계값</text>}
      <text x={543} y={35}>첫 단계 대비</text>
    </g>
    {stages.map(({ width, percent }, i) => {
      const point = points[i], next = stages[i + 1];
      const y = 153 + step * (i - (stages.length - 1) / 2);
      const bottom = y + (step - gap) / 2;
      const ratio = percent.length < 10 ? percent : numberText(percent.slice(0, -1), 68, 12) + "%";
      return mark(point, <>
        <rect x={8} y={y - step / 2} width={544} height={step} rx={4} fill={active(point) ? accent : "transparent"} fillOpacity={.1} />
        {next && <polygon points={[[middle - width * half, bottom], [middle + width * half, bottom],
          [middle + next.width * half, bottom + gap], [middle - next.width * half, bottom + gap]].join(" ")}
          fill={accent} opacity={.17} pointerEvents="none" />}
        <rect x={middle - half * width} y={bottom - step + gap} width={half * width * 2}
          height={step - gap} rx={2} fill={accent} opacity={opacity(point)} />
        <text x={17} y={y + 4} fontWeight={active(point) ? 700 : 400}>{fit(clean(point.label), 98)}</text>
        {labels && <text x={454} y={y + 4} textAnchor="end" fontWeight={600}>
          {numberText(point.value, 85, 13, point.approximate)}
        </text>}
        <text x={543} y={y + 4} textAnchor="end" fontSize={12} fill={theme.muted}>{ratio}</text>
      </>, " · 첫 단계 대비 " + percent);
    })}
  </>);
}

function radar(kit: ChartKit, raw: string[]) {
  const { frame, points, mark, active, opacity, clean, fit, labels, numberText, theme, accent } = kit;
  if (points.length < 3) return kit.message("레이더 차트에는 그룹이 3개 이상 필요합니다.");
  const data = radarAxes(raw);
  if (!data) return kit.message(precision);
  const { axes, ticks } = data;
  const vertex = (i: number, r: number) => [280 + axes[i].dx * 85 * r, 146 + axes[i].dy * 85 * r];
  const ring = (position?: number) => axes.map((axis, i) => vertex(i, position ?? axis.position)).join(" ");
  return frame(<>
    <text x={14} y={30} fill={theme.muted} fontSize={12}>{kit.grid === false
      ? "축 최댓값 " + numberText(ticks.at(-1)!.value, 110, 12)
      : "눈금 간격 " + numberText(ticks[1].value, 110, 12)}</text>
    {kit.grid !== false && ticks.slice(1, -1).map(tick => <polygon key={tick.value} data-grid="true"
      points={ring(tick.position)} fill="none" stroke={theme.line} />)}
    <polygon points={ring(1)} fill="none" stroke={theme.axis} />
    {axes.map((_, i) => <path key={i} d={"M280 146L" + vertex(i, 1)} stroke={theme.line} />)}
    <polygon points={ring()} fill={accent} fillOpacity={.16} stroke={accent} strokeWidth={2.5} strokeLinejoin="round" />
    {axes.map(({ dx, dy, position }, i) => {
      const point = points[i], [x, y] = vertex(i, position);
      const labelX = 280 + dx * 108, labelY = 146 + dy * 104;
      const centered = Math.abs(dx) < .1;
      const width = centered ? 93 : 147;
      return mark(point, <>
        <circle cx={x} cy={y} r={active(point) ? 6 : 4.75} opacity={opacity(point)}
          fill={accent} stroke={theme.background} strokeWidth={1.8} />
        <g transform={"translate(" + labelX + "," + labelY + ")"} textAnchor={centered ? "middle" : dx < 0 ? "end" : "start"}>
          <text y={labels ? -2 : 4} fontWeight={active(point) ? 700 : 400}>{fit(clean(point.label), width)}</text>
          {labels && <text y={13} fontSize={12} fontWeight={600} fill={accent}>
            {numberText(point.value, width, 12, point.approximate)}
          </text>}
        </g>
      </>);
    })}
  </>);
}

const y = (position: number) => 230 - 179 * position;
const left = 80;

function axes(kit: ChartKit, ticks: { value: string; position: number }[], right: number) {
  const { numberText, theme } = kit;
  return ticks.map(tick => <g key={tick.value}>
    {(kit.grid !== false || tick.value === "0") && <line data-grid={tick.value !== "0" || undefined}
      x1={left} x2={right} y1={y(tick.position)} y2={y(tick.position)} stroke={tick.value === "0" ? theme.axis : theme.line} />}
    <text x={left - 9} y={y(tick.position) + 4} fontSize={12} textAnchor="end" fill={theme.muted}>
      {numberText(tick.value, 65, 12)}<title>{tick.value}</title>
    </text>
  </g>);
}

function pareto(kit: ChartKit, raw: string[]) {
  const { frame, points, mark, labels, active, opacity, clean, fit, numberText, theme, accent } = kit;
  const scale = linearScale(raw), running = paretoSteps(raw);
  if (!scale || !running) return kit.message(precision);
  const right = 498, step = (right - left) / points.length, width = Math.min(83, step * .69);
  const x = (i: number) => left + step * (i + .5);
  const line = running.map(({ position }, i) => [x(i), y(position)]).join(" ");
  return frame(<>
    {kit.legend !== "hidden" && <g data-legend="top">
      <rect x={left} y={23} width={10} height={10} rx={2} fill={accent} />
      <text x={left + 16} y={33} fill={theme.muted} fontSize={12}>집계값</text>
      <path d="M157 28h24" fill="none" stroke={theme.ink} strokeWidth={2} />
      <circle cx={169} cy={28} r={3.5} fill={theme.ink} />
      <text x={188} y={33} fill={theme.muted} fontSize={12}>표시 그룹 누적 비율</text>
    </g>}
    {axes(kit, scale.ticks, right)}
    {[0, 25, 50, 75, 100].map(tick => <text key={tick} x={right + 9} y={y(tick / 100) + 4} fill={theme.muted} fontSize={12}>{tick}%</text>)}
    {points.map((point, i) => <rect key={i} x={x(i) - width / 2} y={y(scale.positions[i])}
      width={width} height={y(0) - y(scale.positions[i])} rx={2} fill={accent} opacity={opacity(point)} />)}
    <polyline points={line} stroke={theme.background} strokeWidth={5} fill="none" strokeLinejoin="round" />
    <polyline points={line} stroke={theme.ink} strokeWidth={2.25} fill="none" strokeLinejoin="round" />
    {points.map((point, i) => {
      const top = y(scale.positions[i]), center = y(running[i].position);
      const labelY = center < top && center > top - 28 ? center - 10 : top - 10;
      return mark(point, <>
        <rect x={x(i) - step / 2} y={44} width={step} height={226} fill={active(point) ? accent : "transparent"} fillOpacity={.1} />
        <circle cx={x(i)} cy={center} r={active(point) ? 6 : 4.5} fill={theme.ink} stroke={theme.background} strokeWidth={1.6} />
        {labels && <text x={x(i)} y={labelY} textAnchor="middle" fontWeight={600} fontSize={12}
          paintOrder="stroke" stroke={theme.background} strokeWidth={3}>
          {numberText(point.value, step - 4, 12, point.approximate)}
        </text>}
        <text x={x(i)} y={260} textAnchor="middle" fontWeight={active(point) ? 700 : 400}>{fit(clean(point.label), step - 5)}</text>
      </>, " · 누적 " + running[i].percent);
    })}
  </>);
}

function waterfall(kit: ChartKit, raw: string[]) {
  const { frame, points, mark, labels, active, opacity, clean, fit, numberText, theme, accent } = kit;
  const data = waterfallSteps(raw);
  if (!data) return kit.message(precision);
  const { totals, axis } = data;
  const right = 547, step = (right - left) / (points.length + 1), width = Math.min(80, step * .66);
  const x = (i: number) => left + step * (i + .5);
  const totalX = x(points.length);
  const down = kit.dark ? "#ffad88" : "#bc5225";
  const labelSize = step < 52 ? 11 : 12;
  const block = (i: number, start: number, end: number, color: string, value: string, approximate: boolean) => <>
    <rect x={x(i) - width / 2} y={Math.min(start, end)} width={width} height={Math.abs(end - start)} rx={1.5} fill={color} />
    {labels && <text x={x(i)} y={end + (end > start ? 16 : -8)} textAnchor="middle" fontSize={labelSize} fontWeight={600}
      paintOrder="stroke" stroke={theme.background} strokeWidth={3}>
      {numberText(value, step - 3, labelSize, approximate)}
    </text>}
  </>;
  const final = totals.at(-1)!;
  const approximate = points.some(p => p.approximate);
  let rounded = false;
  return frame(<>
    {kit.legend !== "hidden" && <g data-legend="top">
      {["증가", "감소", "표시값 누계"].map((label, i) => <g key={label} transform={"translate(" + (left + 66 * i) + ",23)"}>
        <rect width={10} height={10} rx={2} fill={[accent, down, theme.ink][i]} />
        <text x={16} y={10} fill={theme.muted} fontSize={12}>{label}</text>
      </g>)}
    </g>}
    {axes(kit, axis.ticks, right)}
    {points.map((point, i) => {
      const start = y(i ? axis.positions[i - 1] : axis.zero), end = y(axis.positions[i]);
      rounded ||= point.approximate;
      return mark(point, <>
        <rect x={x(i) - step / 2} y={42} width={step} height={228} fill={active(point) ? accent : "transparent"} fillOpacity={.1} />
        <line x1={x(i) + width / 2} x2={x(i + 1) - width / 2} y1={end} y2={end} stroke={theme.axis} strokeDasharray="3 2" />
        <g opacity={opacity(point)}>{block(i, start, end, end > start ? down : accent, point.value, point.approximate)}</g>
        <text x={x(i)} y={262} textAnchor="middle" fontWeight={active(point) ? 700 : 400}>{fit(clean(point.label), step - 5)}</text>
      </>, " · 누계 " + (rounded ? "≈" : "") + totals[i]);
    })}
    <g>{kit.tooltip !== "off" && <title>{"표시값 누계 " + (approximate ? "≈" : "") + final}</title>}
      {block(points.length, y(axis.zero), y(axis.positions.at(-1)!), theme.ink, final, approximate)}
      <text x={totalX} y={262} textAnchor="middle" fontWeight={600}>누계</text>
    </g>
  </>);
}
