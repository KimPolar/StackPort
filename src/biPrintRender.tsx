import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { chartReport, exportChart, ReportPlot, type ExportChart, type ReportSnapshot } from "./BiReport";
import { collectPlots, type PrintPlan } from "./biPrint";
import { plotNodes } from "./biScene";

export function artwork({ title, subtitle, total, summary, svg }: ExportChart) {
  return { title, subtitle, total, nodes: plotNodes(svg),
    columns: [summary.dimension, summary.axis, summary.measure].filter(name => name !== null) };
}

// Use the same frozen dataset and React plot as the visible dashboard. A
// detached root keeps the active tab, scroll position and chart focus intact.
// At most one extra SVG tree is live between iterations.
export async function printArtwork(
  snapshot: ReportSnapshot, visible: ExportChart[], dark: boolean, plan: PrintPlan,
  advance: (name: string, at: number) => Promise<void>, signal: AbortSignal,
) {
  const { sheets, page, data, indices } = snapshot;
  const staging = document.createElement("div");
  const root = createRoot(staging);
  function render(index: number, position: number) {
    const sheet = sheets[index];
    let plot: ExportChart;
    if (index === page) plot = visible[position];
    else {
      const report = chartReport(data, sheet.charts[position], indices);
      flushSync(() => root.render(<ReportPlot report={report} data={data} dark={dark} />));
      const svg = staging.querySelector("svg");
      if (!svg) throw new Error("차트를 그리지 못했습니다.");
      plot = exportChart(report, data, svg);
    }
    if (plot.svg.dataset.chartError) {
      throw new Error("‘" + sheet.name + "’ 페이지의 ‘" + plot.title + "’ 차트를 그릴 수 없습니다. 데이터와 필터를 확인하세요.");
    }
    return artwork(plot);
  }
  try {
    return await collectPlots(plan, render, advance, signal);
  } finally {
    root.unmount();
  }
}
