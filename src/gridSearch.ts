import { gridSearchIssue, searchGrid, type GridSearchOptions, type GridSearchRequest, type GridSearchResult } from "./gridSearchCore";
export { searchGrid, type GridHit, type GridSearchOptions, type GridSearchResult } from "./gridSearchCore";

const workerError = "정규식 검색을 실행할 수 없습니다. 다시 시도하거나 일반 검색을 사용하세요.";

export async function runGridSearch(rows: (string | null)[][], options: GridSearchOptions,
  signal: AbortSignal): Promise<GridSearchResult> {
  if (signal.aborted) return { hits: [] };
  if (!options?.regex) return searchGrid(rows, options);
  // Reject oversized pages before structured cloning on the main thread.
  const error = gridSearchIssue(rows, options);
  if (error) return { hits: [], error };
  if (!options.query) return { hits: [] };
  return new Promise(resolve => {
    let worker: Worker;
    try {
      worker = new Worker(new URL("./gridSearch.worker.ts", import.meta.url), { type: "module" });
    } catch {
      resolve({ hits: [], error: workerError });
      return;
    }
    let settled = false;
    function finish(result: GridSearchResult) {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      signal.removeEventListener("abort", cancel);
      worker.terminate();
      resolve(result);
    }
    const cancel = () => finish({ hits: [] });
    const deadline = setTimeout(() => finish({
      hits: [], error: "정규식 검색이 1.5초를 넘어 중단했습니다. 반복 조건이나 검색 범위를 줄이세요.",
    }), 1500);
    signal.addEventListener("abort", cancel, { once: true });
    worker.onmessage = (event: MessageEvent<GridSearchResult>) => finish(event.data);
    worker.onerror = event => { event.preventDefault(); finish({ hits: [], error: workerError }); };
    worker.onmessageerror = () => finish({ hits: [], error: workerError });
    try {
      worker.postMessage({ rows, options } satisfies GridSearchRequest);
    } catch {
      finish({ hits: [], error: workerError });
    }
  });
}
