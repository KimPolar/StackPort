import type { ChartSpec } from "./BiInspector";
import { maxPageCharts, maxPages, type BiPage } from "./biLayout";

export type Sheet = { name: string; charts: ChartSpec[] };
export type PageChange =
  | { kind: "add"; name: string; chart: ChartSpec }
  | { kind: "duplicate"; firstId: number }
  | { kind: "rename"; name: string }
  | { kind: "delete" }
  | { kind: "reorder"; to: number }
  | { kind: "transfer"; chartId: number; to: number };

const defaultName = "페이지 1";

// Layout validation has already checked that the slices cover every chart.
// Keep each page with its own chart objects during edits and flatten only
// for persistence, calculated-field changes and usage checks.
export function splitPages(charts: ChartSpec[], pages?: readonly BiPage[]): Sheet[] {
  if (!pages?.length) return [{ name: defaultName, charts }];
  let offset = 0;
  return pages.map(({ name, count }) => {
    const start = offset;
    offset += count;
    return { name, charts: charts.slice(start, offset) };
  });
}

export function pageSettings(sheets: readonly Sheet[]): BiPage[] | undefined {
  if (sheets.length === 1 && sheets[0].name === defaultName) return undefined;
  return sheets.map(({ name, charts }) => ({ name, count: charts.length }));
}

export function pageNameError(sheets: readonly Sheet[], value: string, except?: number) {
  if (!value.trim()) return "페이지 이름을 입력하세요.";
  if (value.length > 40 || /\p{Cc}/u.test(value)) return "제어 문자를 빼고 40자 이내로 입력하세요.";
  return sheets.some((sheet, i) => i !== except && sheet.name === value.trim()) ? "이미 사용 중인 페이지 이름입니다." : "";
}

export function suggestPage(sheets: readonly Sheet[], original?: string) {
  for (let i = 1; ; i++) {
    const suffix = i === 1 ? " 사본" : " 사본 " + i;
    // The storage limit is in UTF-16 code units. Never cut a surrogate pair.
    const name = original ? original.slice(0, 40 - suffix.length).replace(/[\uD800-\uDBFF]$/, "").trimEnd() + suffix : "페이지 " + i;
    if (!sheets.some(sheet => sheet.name === name)) return name;
  }
}

export function changePage(sheets: Sheet[], index: number, change: PageChange) {
  const page = sheets[index];
  if (!page) return;
  const next = sheets.slice();
  switch (change.kind) {
    case "add":
    case "duplicate": {
      if (sheets.length >= maxPages) return;
      const adding = change.kind === "add";
      const name = adding ? change.name.trim() : suggestPage(sheets, page.name);
      if (pageNameError(sheets, name)) return;
      const charts = adding ? [change.chart] : page.charts.map((chart, i) => ({ ...chart, id: change.firstId + i }));
      const at = adding ? sheets.length : index + 1;
      next.splice(at, 0, { name, charts });
      return { sheets: next, index: at };
    }
    case "rename":
      if (pageNameError(sheets, change.name, index)) return;
      next[index] = { ...page, name: change.name.trim() };
      return { sheets: next, index };
    case "delete":
      if (sheets.length <= 1) return;
      next.splice(index, 1);
      return { sheets: next, index: Math.min(index, next.length - 1) };
    case "reorder":
    case "transfer": {
      const target = sheets[change.to];
      if (!target || change.to === index) return;
      if (change.kind === "reorder") {
        next.splice(index, 1);
        next.splice(change.to, 0, page);
      } else {
        const chart = page.charts.find(item => item.id === change.chartId);
        if (!chart || page.charts.length === 1 || target.charts.length >= maxPageCharts) return;
        next[index] = { ...page, charts: page.charts.filter(item => item !== chart) };
        next[change.to] = { ...target, charts: [...target.charts, chart] };
      }
      return { sheets: next, index: change.to };
    }
  }
}

export function nextPage(index: number, count: number, step: 1 | -1) {
  return (index + count + step) % count;
}
