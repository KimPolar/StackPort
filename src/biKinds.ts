import type { Grouping } from "./biAggregate";

export const kinds = {
  bar: "세로 막대", horizontal: "가로 막대", lollipop: "롤리팝", table: "표", kpi: "KPI",
  line: "선", area: "영역", waterfall: "폭포", pareto: "파레토", funnel: "깔때기",
  pie: "원형", donut: "도넛", treemap: "트리맵", radar: "레이더",
  histogram: "히스토그램", box: "상자그림", range: "범위",
  scatter: "산점도", bubble: "버블", heatmap: "히트맵", map: "지도",
} as const;

export type ChartKind = keyof typeof kinds;
export type ChartGrouping = Grouping & { kind: ChartKind; axis?: number };
// Omitted fields keep the appearance of dashboards saved before these controls.
export type ChartAppearance = { tooltip?: "rows" | "off"; legend?: "left" | "hidden"; grid?: false };
export const movableLegend = (kind: ChartKind) => kind === "pie" || kind === "donut" || kind === "treemap";
export const hasLegend = (kind: ChartKind) => movableLegend(kind)
  || ["pareto", "waterfall", "box", "range", "heatmap"].includes(kind);
export const hasGrid = (kind: ChartKind) => ["bar", "horizontal", "lollipop", "line", "area", "pareto", "waterfall",
  "scatter", "bubble", "histogram", "box", "range", "radar"].includes(kind);

export function changeAppearance(kind: ChartKind, { legend, grid }: ChartAppearance): ChartAppearance {
  return { legend: (legend === "left" ? movableLegend(kind) : hasLegend(kind)) ? legend : undefined,
    grid: hasGrid(kind) ? grid : undefined };
}

export function validAppearance({ kind, legend, grid, tooltip }: ChartAppearance & { kind: ChartKind }) {
  return (tooltip === undefined || tooltip === "rows" || tooltip === "off")
    && (legend === undefined || (legend === "left" && movableLegend(kind)) || (legend === "hidden" && hasLegend(kind)))
    && (grid === undefined || (grid === false && hasGrid(kind)));
}
export const chartFamilies = [
  ["비교와 요약", ["bar", "horizontal", "lollipop", "table", "kpi"]],
  ["추세와 단계", ["line", "area", "waterfall", "pareto", "funnel"]],
  ["구성과 비율", ["pie", "donut", "treemap", "radar"]],
  ["분포", ["histogram", "box", "range"]],
  ["관계와 위치", ["scatter", "bubble", "heatmap", "map"]],
] as const;

export const paired = (kind: ChartKind): kind is "scatter" | "bubble" | "map" | "heatmap" =>
  kind === "scatter" || kind === "bubble" || kind === "map" || kind === "heatmap";
export const statistical = (kind: ChartKind): kind is "histogram" | "box" | "range" =>
  kind === "histogram" || kind === "box" || kind === "range";

export function validGrouping(chart: ChartGrouping) {
  const { kind, dimension, axis, rollup, measure, sort } = chart;
  if (!Object.hasOwn(kinds, kind)) return false;
  if (paired(kind)) {
    if (dimension === null || axis === undefined || axis === dimension) return false;
    if (kind === "scatter" && rollup !== "count") return false;
    if ((kind === "bubble" || kind === "map") && rollup !== "count" && rollup !== "sum") return false;
  } else if (axis !== undefined) return false;
  if (kind === "histogram") return dimension === null && rollup === "count" && measure !== null;
  if ((kind === "box" || kind === "range") && rollup !== "mean") return false;
  if (kind === "pareto" && sort !== "desc") return false;
  return (rollup === "count") === (measure === null);
}
