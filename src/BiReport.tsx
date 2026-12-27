import { BiChart } from "./BiChart";
import { chartSettings, type ChartSpec, type Report } from "./BiInspector";
import { analyze } from "./biAnalysis";
import { columnName, type BiSnapshot } from "./biData";
import type { Sheet } from "./biPages";
import type { Rollup, Point } from "./biAggregate";
import type { ChartKind } from "./biKinds";

const number = (n: number) => n.toLocaleString("ko-KR");

export type ReportSnapshot = {
  sheets: Sheet[]; page: number; data: BiSnapshot; indices: number[];
};

export type ChartSummary = {
  kind: ChartKind; dimension: string | null; axis: string | null; measure: string | null; rollup: Rollup; groups: Point[];
};
export type ExportChart = { title: string; subtitle: string; total: string; svg: SVGSVGElement; summary: ChartSummary };

export function chartReport(data: BiSnapshot, chart: ChartSpec, indices: number[]): Report {
  const summary = analyze(data, chart, indices);
  const description = chartSettings(data, chart);
  const subtitle = (chart.title.trim() ? description + " · " : "") + "집계 " + number(summary.used) + "행"
    + (summary.skipped ? " · 제외 " + number(summary.skipped) + "행" : "")
    + (summary.totalGroups > summary.groups.length ? " · " + number(summary.totalGroups) + "개 그룹 중 " + summary.groups.length + "개 표시" : "")
    + (chart.kind === "pie" || chart.kind === "donut" ? " · 표시한 값 기준 비율" : "");
  return { chart, title: chart.title.trim() || description, subtitle, summary };
}

export function exportChart({ chart, title, subtitle, summary }: Report, data: BiSnapshot, plot: SVGSVGElement): ExportChart {
  // The interactive plot uses the keyboard/pointer overlay. Only the detached
  // export copy needs native SVG titles, so the two never overlap on screen.
  const svg = plot.cloneNode(true) as SVGSVGElement;
  for (const mark of Array.from(svg.querySelectorAll<SVGElement>("[data-tip], [data-outlier]"))) {
    const text = mark.dataset.outlier ?? mark.getAttribute("aria-label");
    if (text) {
      const node = document.createElementNS("http://www.w3.org/2000/svg", "title");
      node.textContent = text;
      mark.prepend(node);
    }
  }
  const total = [
    chart.kind === "box" || chart.kind === "range" ? "전체 평균" : "전체 집계값",
    (summary.approximate ? "≈ " : "") + (summary.total ?? "없음"),
    chart.kind === "histogram" ? "행" : chart.unit,
  ].join(" ").trim();
  return { title, subtitle, total, svg, summary: {
    kind: chart.kind, axis: chart.axis === undefined ? null : data.columns[chart.axis],
    dimension: chart.dimension === null ? null : data.columns[chart.dimension],
    measure: chart.measure === null ? null : data.columns[chart.measure],
    rollup: chart.rollup, groups: summary.groups,
  } };
}

export function ReportPlot({ report, data, dark, selected, onSelect }: {
  report: Report; data: BiSnapshot; dark: boolean; selected?: ReadonlySet<string>;
  onSelect?: (key: string, additive: boolean, extend: boolean) => void;
}) {
  const { chart, title, summary } = report;
  return <BiChart {...chart} points={summary.groups} title={title} dark={dark} total={summary.total}
    totalApproximate={summary.approximate} unit={chart.kind === "histogram" ? "행" : chart.unit}
    axisNames={chart.dimension !== null && chart.axis !== undefined
      ? { x: columnName(data, chart.dimension), y: columnName(data, chart.axis) } : undefined}
    onSelect={onSelect ?? (() => {})} selected={selected ?? new Set()} />;
}
