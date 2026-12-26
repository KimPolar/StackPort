import { searchGrid, type GridSearchRequest } from "./gridSearchCore";

self.addEventListener("message", (event: MessageEvent<GridSearchRequest>) => {
  const { rows, options } = event.data;
  self.postMessage(searchGrid(rows, options));
});
