import { filterTerminalLines, TerminalFilterError, type TerminalFilterRequest } from "./terminalFilter";

self.addEventListener("message", (event: MessageEvent<TerminalFilterRequest>) => {
  try {
    self.postMessage({ result: filterTerminalLines(event.data) });
  } catch (error) {
    self.postMessage({
      error: error instanceof TerminalFilterError ? error.message : "터미널 출력을 필터링할 수 없습니다.",
    });
  }
});
