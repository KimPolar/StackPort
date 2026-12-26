export type GridSearchOptions = { query: string; caseSensitive: boolean; regex: boolean; whole: boolean };
export type GridHit = { row: number; column: number };
export type GridSearchResult = { hits: GridHit[]; error?: string };
export type GridSearchRequest = { rows: (string | null)[][]; options: GridSearchOptions };

// Count UTF-16 units without copying the page. Limiting all cells, even NULLs,
// bounds the size of both the worker message and the largest possible hit list.
export function gridSearchIssue(rows: GridSearchRequest["rows"], options: GridSearchOptions) {
  const invalid = "검색할 셀과 검색 옵션을 확인하세요.";
  if (typeof options?.query !== "string" || typeof options.regex !== "boolean" ||
      typeof options.caseSensitive !== "boolean" || typeof options.whole !== "boolean" || !Array.isArray(rows)) return invalid;
  if (!options.query) return;
  if (options.query.length > 512) return "검색어는 512자 이내로 줄이세요.";
  if (rows.length > 1000) return "검색할 범위를 1,000행 이내로 줄이세요.";
  let cells = 0, units = 0;
  for (const row of rows) {
    if (!Array.isArray(row)) return invalid;
    cells += row.length;
    if (cells > 65536) return "검색할 범위를 65,536개 셀 이내로 줄이세요.";
    for (const value of row) {
      if (value === null) continue;
      if (typeof value !== "string") return invalid;
      units += value.length;
      if (units > 8 * 1024 * 1024) return "검색할 범위를 8,388,608자 이내로 줄이세요.";
    }
  }
}

// Synchronous core for the worker and tests. The UI uses runGridSearch so
// user-defined expressions never execute on the browser's main thread.
export function searchGrid(rows: GridSearchRequest["rows"], options: GridSearchOptions): GridSearchResult {
  const error = gridSearchIssue(rows, options);
  if (error) return { hits: [], error };
  const { query, caseSensitive, regex, whole } = options;
  if (!query) return { hits: [] };
  try {
    // Escape literals as in editor search, retaining Unicode case folding.
    // Compile before adding anchors to reject unbalanced user groups.
    const source = regex ? query : query.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");
    const flags = caseSensitive ? "u" : "iu";
    const pattern = new RegExp(source, flags);
    const match = whole ? new RegExp("^(?:" + pattern.source + ")$", flags) : pattern;
    const hits: GridHit[] = [];
    for (const [row, cells] of rows.entries()) {
      for (const [column, value] of cells.entries()) {
        if (value !== null && match.test(value)) hits.push({ row, column });
      }
    }
    return { hits };
  } catch {
    return { hits: [], error: "정규식 문법을 확인하거나 더 단순한 검색어를 사용하세요." };
  } finally {
    // Avoid retaining the last cell in legacy RegExp statics.
    /^/.test("");
  }
}
