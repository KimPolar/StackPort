import type { BiPage } from "./biLayout";

export type PrintRange = "current" | "all" | "selected";

export function printPlan(pages: readonly BiPage[], active: number, range: PrintRange, picked: ReadonlySet<number>) {
  let sheetCount = 0;
  let chartCount = 0;
  const entries = pages.flatMap(({ name, count }, index) => {
    if (range === "current" ? index !== active : range === "selected" && !picked.has(index)) return [];
    const start = sheetCount + 1;
    sheetCount += Math.ceil(count / 4);
    chartCount += count;
    return [{ index, name, count, start, end: sheetCount }];
  });
  return { entries, sheetCount, chartCount };
}

export type PrintPlan = ReturnType<typeof printPlan>;

// Generate one chart at a time, in tab order. Do not start the native write
// until the entire selection is ready, including any off-screen charts.
export async function collectPlots<T>(
  plan: PrintPlan, render: (page: number, position: number) => T,
  advance: (name: string, at: number) => Promise<void>, signal: AbortSignal,
) {
  if (!plan.entries.length) throw new Error("내보낼 페이지를 선택하세요.");
  const plots: T[] = [];
  const encoder = new TextEncoder();
  let bytes = 0;
  for (const { index, name, count } of plan.entries) {
    for (let i = 0; i < count; i++) {
      signal.throwIfAborted();
      await advance(name, plots.length + 1);
      signal.throwIfAborted();
      const plot = render(index, i);
      // Limit the IPC payload as well as the final print document in Rust.
      bytes += encoder.encode(JSON.stringify(plot)).byteLength;
      if (bytes > 32 * 1024 * 1024) throw new Error("차트 데이터가 너무 큽니다. 페이지를 나누어 저장하세요.");
      plots.push(plot);
    }
  }
  return { pages: plan.entries.map(({ name, count }) => ({ name, count })), charts: plots };
}
