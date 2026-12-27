import type { ReactNode } from "react";
import { linearScale, pieFractions, pieLabels, shortNumber, validValue } from "./biChartGeometry";
import { categoryChart } from "./BiCategoryCharts";
import { coordinateChart } from "./BiCoordinateCharts";
import { distributionChart } from "./BiDistributionCharts";
import type { Point } from "./biAggregate";
import type { ChartKit } from "./biChartKit";
import { paired, statistical, type ChartAppearance, type ChartKind } from "./biKinds";
import { worldPath } from "./biWorld";

type Props = ChartAppearance & {
  kind: ChartKind;
  axisNames?: ChartKit["axisNames"];
  points: readonly Point[];
  unit: string;
  color: string;
  labels: boolean;
  onSelect: (key: string, additive: boolean, extend: boolean) => void;
  selected: ReadonlySet<string>;
  title: string;
  dark: boolean;
  total: string | null;
  totalApproximate?: boolean;
};

const light = { background: "#ffffff", ink: "#213733", muted: "#526a5f", line: "#dce7df", axis: "#81988e" };
const night = { background: "#202b29", ink: "#edf5f0", muted: "#b4c9be", line: "#3a4b46", axis: "#869f96" };
const clean = (text: string) => text.replace(/[\p{Cc}\p{Cs}\ufffe\uffff]/gu, " ");

// Conservative em widths for Segoe UI and Malgun Gothic, including in exported images.
function em(char: string) {
  if (/[\s.,:;|il!]/.test(char)) return .33;
  if (/[0-9]/.test(char)) return .59;
  if (/[a-z-]/.test(char) && char !== "w" && char !== "m") return .64;
  if (/[A-Z]/.test(char) && char !== "W" && char !== "M") return .79;
  return 1.08;
}

function fit(text: string, width: number, size = 13) {
  const parts = [];
  let room = width / size;
  for (const char of text) {
    room -= em(char);
    if (room < 0) {
      room += em(char);
      while (parts.length && room < 1.08) room += em(parts.pop()!);
      return room >= 1.08 ? parts.join("") + "…" : "";
    }
    parts.push(char);
  }
  return text;
}

function numberText(value: string, width: number, size: number, approximate = false) {
  const exact = (approximate ? "≈" : "") + value;
  if (fit(exact, width, size) === exact) return exact;
  for (const digits of [4, 3, 2, 1]) {
    let compact = shortNumber(value, digits);
    if (approximate && !compact.startsWith("≈")) compact = "≈" + compact;
    if (fit(compact, width, size) === compact) return compact;
  }
  // Never truncate a number into a different number.
  return "";
}

function palette(hex: string, dark: boolean) {
  const color = /^#[a-f0-9]{6}$/i.test(hex) ? hex : "#1a755c";
  const [r, g, b] = [1, 3, 5].map(start => parseInt(color.slice(start, start + 2), 16));
  const max = Math.max(r, g, b), span = max - Math.min(r, g, b);
  const hue = !span ? 0 : 60 * (max === r ? (g - b) / span : max === g ? (b - r) / span + 2 : (r - g) / span + 4);
  const luminance = .21 * r + .72 * g + .07 * b;
  return (i: number) => {
    if (!i && (dark ? luminance > 138 : luminance < 170)) return color;
    const lightness = (dark ? 66 : 42) + [0, 6, -4][i % 3];
    return `hsl(${Math.round(hue + i * 137.5)}, 58%, ${lightness}%)`;
  };
}

function sector(start: number, end: number, donut: boolean) {
  const pair = (turn: number, radius: number) =>
    (132 + Math.sin(turn * Math.PI * 2) * radius) + " " + (140 - Math.cos(turn * Math.PI * 2) * radius);
  const large = end - start > .5 ? 1 : 0;
  const outer = "M" + pair(start, 110) + " A110 110 0 " + large + " 1 " + pair(end, 110);
  return outer + (donut ? " L" + pair(end, 60) + " A60 60 0 " + large + " 0 " + pair(start, 60) : " L132 140") + " Z";
}

export function BiChart({ kind, points, axisNames, unit, color, labels, onSelect, selected, title, dark, total, totalApproximate,
  legend, grid, tooltip }: Props) {
  const theme = dark ? night : light;
  const tone = palette(color, dark);
  const accent = tone(0);
  const active = (point: Point) => selected.has(point.key);
  const highlighted = points.some(active);
  const opacity = (point: Point) => highlighted && !active(point) ? .36 : 1;
  const suffix = unit ? " " + clean(unit) : "";
  const titleText = clean(title);
  const raw = points.map(p => p.value);

  function frame(children: ReactNode, warning = false) {
    return <svg xmlns="http://www.w3.org/2000/svg" role="group" aria-label={titleText} data-chart-error={warning || undefined}
      viewBox="0 0 560 280" width="100%" style={{ display: "block", height: "auto", fontVariantNumeric: "tabular-nums" }}
      fontFamily="Segoe UI, Malgun Gothic, sans-serif" fontSize={13} fill={theme.ink}>
      <rect width="560" height="280" fill={theme.background} />
      {!warning && suffix && <text x={546} y={15} fontSize={12} textAnchor="end" fill={theme.muted}>
        {fit("단위 " + clean(unit), 210, 12)}<title>{clean(unit)}</title>
      </text>}
      {children}
    </svg>;
  }
  function message(reason: string) {
    return frame(<text x={280} y={145} textAnchor="middle" fill={theme.muted} fontSize={15}>{reason}</text>, true);
  }
  function mark(point: Point, children: ReactNode, detail = "") {
    const group = clean(point.label);
    const value = (point.approximate ? "≈" : "") + point.value + suffix;
    const count = tooltip === "rows" ? " · 집계 행 " + point.rows.length.toLocaleString("ko-KR") + "개" : "";
    const label = group + " · " + value + detail + count;
    return <g key={point.key} role="button" tabIndex={0} aria-pressed={active(point)} aria-label={label}
      data-tip={tooltip !== "off" ? group.length : undefined}
      style={{ cursor: "pointer", outlineOffset: "-2px" }}
      onClick={event => onSelect(point.key, event.ctrlKey || event.metaKey, event.shiftKey)}
      onKeyDown={event => {
        if (event.key !== "Enter" && event.key !== " ") return;
        event.preventDefault();
        if (!event.repeat) onSelect(point.key, event.ctrlKey || event.metaKey, event.shiftKey);
      }}>
      {children}
    </g>;
  }

  if (!points.length) return message("표시할 데이터가 없습니다.");
  if (points.length > (paired(kind) ? kind === "heatmap" ? 144 : 500 : 12)) return message("표시할 그룹 수를 줄이세요.");
  if (!raw.every(validValue)) return message("차트에 표시할 수 없는 숫자가 있습니다.");

  const kit: ChartKit = { points, theme, accent, dark, labels, tone, frame, message, mark, active, opacity,
    clean, fit, numberText, axisNames, worldPath, legend, grid, tooltip };
  if (paired(kind)) return coordinateChart(kind, kit);
  if (statistical(kind)) return distributionChart(kind, kit);
  if (kind === "table" || kind === "treemap" || kind === "funnel" || kind === "radar" || kind === "pareto" || kind === "waterfall") {
    return categoryChart(kind, kit);
  }

  if (kind === "pie" || kind === "donut") {
    const donut = kind === "donut";
    if (raw.some(value => value.startsWith("-")) || raw.every(value => value === "0")) {
      return message("원형 차트에는 음수가 없고 합계가 양수인 값이 필요합니다.");
    }
    const slices = pieFractions(raw);
    if (!slices) return message("값의 차이가 너무 커서 비율을 표시할 수 없습니다.");
    const step = Math.min(35, 238 / points.length);
    const direct = legend === "hidden" ? pieLabels(slices) : null;
    const center = direct ? 280 : legend === "left" ? 428 : 132;
    return frame(<>
      {donut && <>
        <text x={center} y={138} textAnchor="middle" fontSize={28} fontWeight={650}>{points.length}개</text>
        <text x={center} y={160} textAnchor="middle" fill={theme.muted}>표시 그룹</text>
      </>}
      {points.map((point, i) => {
        const { start, end, percent } = slices[i];
        const y = 144 + step * (i - (points.length - 1) / 2);
        const fill = tone(i);
        const callout = direct?.[i];
        const tx = callout?.right ? 411 : 149;
        const tag = callout?.compact && labels;
        const anchor = callout?.right ? "start" : "end";
        return mark(point, <>
          {end > start && <g opacity={opacity(point)} transform={center !== 132 ? "translate(" + (center - 132) + " 0)" : undefined}>
            {end - start === 1
              ? <circle cx={132} cy={140} r={donut ? 85 : 110} fill={donut ? "none" : fill}
                  stroke={donut ? fill : "none"} strokeWidth={50} />
              : <path d={sector(start, end, donut)} fill={fill} stroke={theme.background} strokeWidth={1.5} />}
          </g>}
          {callout ? <g>
            {end > start && <polyline points={[[callout.x, callout.y], [callout.right ? 394 : 166, callout.y],
              [callout.right ? 405 : 155, callout.row]].join(" ")} fill="none" stroke={fill} strokeWidth={1.5} />}
            <rect x={callout.right ? 407 : 8} y={callout.row - (callout.compact ? 9 : 17)}
              width={145} height={callout.compact ? 18 : 34} rx={3} fill={active(point) ? fill : "transparent"} fillOpacity={.14} />
            <text x={tx} y={callout.row + (labels && !tag ? -2 : 4)} textAnchor={anchor} fontWeight={active(point) ? 700 : 500}>
              {fit(clean(point.label), tag ? 66 : 136)}
            </text>
            {labels && <text x={tag ? callout.right ? 549 : 11 : tx} y={callout.row + (tag ? 4 : 13)}
              fill={theme.muted} textAnchor={tag ? callout.right ? "end" : "start" : anchor} fontSize={12}>
              {numberText(point.value, tag ? 66 : 75, 12, point.approximate)}{!tag && "  " + percent}
            </text>}
          </g> : <g data-legend={legend ?? "right"} transform={legend === "left" ? "translate(-250 0)" : undefined}>
            <rect x={258} y={y - step / 2} width={294} height={step} rx={4}
              fill={active(point) ? fill : "transparent"} fillOpacity={.14} />
            <circle cx={270} cy={y} r={5} fill={fill} opacity={opacity(point)} />
            <text x={283} y={y + 4} fontWeight={active(point) ? 700 : 400}>{fit(clean(point.label), labels ? 113 : 198)}</text>
            {labels && <text x={482} y={y + 4} textAnchor="end" fontWeight={600}>
              {numberText(point.value, 80, 13, point.approximate)}
            </text>}
            <text x={547} y={y + 4} textAnchor="end" fill={theme.muted}>{percent}</text>
          </g>}
        </>, " · " + percent);
      })}
    </>);
  }

  if (kind === "kpi") {
    if (total === null || !validValue(total)) return message("전체 집계를 표시할 수 없습니다.");
    const step = Math.min(40, 238 / points.length);
    const size = [42, 32, 24, 18].find(px => fit(total, 207, px) === total) ?? 28;
    return frame(<>
      <line x1={250} x2={250} y1={32} y2={248} stroke={theme.line} />
      <text x={127} y={100} textAnchor="middle" fill={theme.muted} fontSize={14}>전체 집계</text>
      <text x={127} y={151} textAnchor="middle" fontWeight={650} fontSize={size} fill={accent}>
        {numberText(total, 226, size, totalApproximate)}
        {tooltip !== "off" && <title>{(totalApproximate ? "≈" : "") + total + suffix}</title>}
      </text>
      {points.map((point, i) => {
        const y = 144 + step * (i - (points.length - 1) / 2);
        return mark(point, <>
          <rect x={261} y={y - step / 2} width={292} height={step} rx={4}
            fill={active(point) ? accent : "transparent"} fillOpacity={.13} />
          <circle cx={273} cy={y} r={4} fill={accent} opacity={opacity(point)} />
          <text x={286} y={y + 4} fontWeight={active(point) ? 700 : 400}>{fit(clean(point.label), labels ? 123 : 254)}</text>
          {labels && <text x={546} y={y + 4} textAnchor="end" fontWeight={600}>
            {numberText(point.value, 128, 13, point.approximate)}
          </text>}
        </>);
      })}
    </>);
  }

  const scale = linearScale(raw);
  if (!scale) return message("값의 정밀도 차이가 너무 커서 같은 축에 표시할 수 없습니다.");
  if (kind === "horizontal") {
    const end = labels ? 446 : 513;
    const x = (fraction: number) => 137 + fraction * (end - 137);
    const baseline = x(scale.zero);
    const step = 220 / points.length;
    const height = Math.min(step * .64, 44);
    return frame(<>
      {scale.ticks.map(tick => <g key={tick.value}>
        {(grid !== false || tick.value === "0") && <line x1={x(tick.position)} x2={x(tick.position)} y1={23} y2={243}
          data-grid={tick.value !== "0" || undefined} stroke={tick.value === "0" ? theme.axis : theme.line} />}
        <text x={x(tick.position)} y={263} fontSize={12} textAnchor="middle" fill={theme.muted}>
          {numberText(tick.value, Math.min(84, (end - 137) / (scale.ticks.length - 1) - 5), 12)}
          <title>{tick.value}</title>
        </text>
      </g>)}
      {points.map((point, i) => {
        const y = 23 + step * (i + .5), position = x(scale.positions[i]);
        return mark(point, <>
          <rect x={6} y={y - step / 2} width={547} height={step} rx={4}
            fill={active(point) ? accent : "transparent"} fillOpacity={.1} />
          <text x={125} y={y + 4} textAnchor="end" fontWeight={active(point) ? 700 : 400}>{fit(clean(point.label), 116)}</text>
          <rect x={Math.min(position, baseline)} y={y - height / 2} height={height} width={Math.abs(position - baseline)}
            rx={2.5} fill={accent} opacity={opacity(point)} />
          {labels && <text x={548} y={y + 4} textAnchor="end" fontWeight={600}>
            {numberText(point.value, 94, 13, point.approximate)}
          </text>}
        </>);
      })}
    </>);
  }

  const left = 83, right = 546;
  const step = (right - left) / points.length;
  const x = (i: number) => left + (i + .5) * step;
  const y = (fraction: number) => 226 - fraction * 187;
  const baseline = y(scale.zero);
  const width = Math.min(84, step * .66);
  const line = scale.positions.map((position, i) => x(i) + "," + y(position)).join(" ");
  return frame(<>
    {scale.ticks.map(tick => <g key={tick.value}>
      {(grid !== false || tick.value === "0") && <line x1={left} x2={right} y1={y(tick.position)} y2={y(tick.position)}
        data-grid={tick.value !== "0" || undefined} stroke={tick.value === "0" ? theme.axis : theme.line} />}
      <text x={left - 10} y={y(tick.position) + 4} fontSize={12} textAnchor="end" fill={theme.muted}>
        {numberText(tick.value, 69, 12)}<title>{tick.value}</title>
      </text>
    </g>)}
    {kind === "area" && <polygon points={x(0) + "," + baseline + " " + line + " " + x(points.length - 1) + "," + baseline}
      fill={accent} fillOpacity={.16} />}
    {(kind === "line" || kind === "area") && <polyline points={line} fill="none" stroke={accent} strokeWidth={2.5} strokeLinejoin="round" />}
    {points.map((point, i) => {
      const position = y(scale.positions[i]);
      const above = position <= baseline;
      return mark(point, <>
        <rect x={x(i) - step / 2 + 1} y={20} width={step - 2} height={252} rx={4}
          fill={active(point) ? accent : "transparent"} fillOpacity={.09} />
        <g opacity={opacity(point)}>
          {kind === "bar" ? <rect x={x(i) - width / 2} y={Math.min(position, baseline)}
            width={width} height={Math.abs(position - baseline)} rx={3} fill={accent} />
            : <>
              {kind === "lollipop" && <line x1={x(i)} x2={x(i)} y1={position} y2={baseline} stroke={accent} strokeWidth={3} />}
              <circle cx={x(i)} cy={position} r={kind === "lollipop" || active(point) ? 6.5 : 5}
                fill={accent} stroke={theme.background} strokeWidth={2} />
            </>}
        </g>
        {labels && <text x={x(i)} y={position + (above ? -10 : 19)} fontSize={12} textAnchor="middle" fontWeight={600}
          paintOrder="stroke" stroke={theme.background} strokeWidth={3}>
          {numberText(point.value, step - 4, 12, point.approximate)}
        </text>}
        <text x={x(i)} y={264} textAnchor="middle" fontSize={13} fontWeight={active(point) ? 700 : 400}>
          {fit(clean(point.label), step - 6)}
        </text>
      </>);
    })}
  </>);
}
