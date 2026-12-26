import type { IMarker, Terminal } from "@xterm/xterm";
import { readTerminalBufferLine, type TerminalBufferLine } from "./terminalBufferLine";
import type { TerminalHighlightSettings } from "./terminalHighlightSettings";
import type { Highlight, HighlightReply, HighlightRequest } from "./terminalHighlights.worker";

const backgrounds = { red: "#f9b4b0", amber: "#ffdb8c", blue: "#a6d5ff", green: "#9fe0bd", purple: "#d7bcfc" };
const workerError = "터미널 강조를 시작하지 못했습니다. 강조 설정을 확인한 뒤 다시 적용하세요.";

function visibleLines(terminal: Terminal) {
  const buffer = terminal.buffer.active;
  const lines: TerminalBufferLine[] = [];
  let remaining = 65536;
  const limit = Math.min(buffer.length, buffer.viewportY + terminal.rows);
  for (let row = buffer.viewportY; row < limit; row++) {
    const line = readTerminalBufferLine(buffer, row, terminal.cols);
    if (!line) {
      while (row + 1 < limit && buffer.getLine(row + 1)?.isWrapped) row++;
      continue;
    }
    row = line.endRow;
    if (!line.text) continue;
    remaining -= line.text.length;
    if (remaining < 0) break;
    lines.push(line);
  }
  return lines;
}

export function attachTerminalHighlights(terminal: Terminal, onError: (message: string) => void) {
  let settings: TerminalHighlightSettings | null = null;
  let worker: Worker | null = null;
  let timer: number | undefined;
  let deadline: number | undefined;
  let dirty = false;
  let markers = new Map<string, IMarker>();

  function paint(lines: TerminalBufferLine[], matches: Highlight[]) {
    const buffer = terminal.buffer.active;
    const cursor = buffer.baseY + buffer.cursorY;
    const keep = new Map<string, IMarker>();
    outer: for (const { line, start, end, color } of matches) {
      for (const { row, x, width } of lines[line].ranges(start, end)) {
        if (row < buffer.viewportY || row >= buffer.viewportY + terminal.rows) continue;
        const key = `${row}/${x}/${width}/${color}`;
        if (keep.has(key)) continue;
        const existing = markers.get(key);
        if (existing?.line === row) {
          keep.set(key, existing);
          markers.delete(key);
        } else {
          const marker = terminal.registerMarker(row - cursor);
          const decoration = terminal.registerDecoration({
            marker, x, width, layer: "bottom", backgroundColor: backgrounds[color], foregroundColor: "#152922",
          });
          if (decoration) {
            decoration.onRender(element => {
              if (element.dataset.terminalHighlight !== color) element.dataset.terminalHighlight = color;
            });
            keep.set(key, marker);
          } else marker.dispose();
        }
        if (keep.size >= 500) break outer;
      }
    }
    // Disposing our markers also removes their decorations, preserving search results.
    for (const marker of markers.values()) marker.dispose();
    markers = keep;
  }

  function stop() {
    window.clearTimeout(timer);
    window.clearTimeout(deadline);
    timer = deadline = undefined;
    worker?.terminate();
    worker = null;
    paint([], []);
  }

  function fail(message: string) {
    settings = null;
    stop();
    onError(message);
  }

  // Coalesce scroll/resize/write events without queueing work behind a slow regex.
  function schedule() {
    if (!settings) return;
    dirty = true;
    if (timer === undefined && deadline === undefined) timer = window.setTimeout(scan, 75);
  }

  function scan() {
    timer = undefined;
    if (!settings || terminal.buffer.active.type !== "normal") return;
    dirty = false;
    const lines = visibleLines(terminal);
    if (!lines.length) { paint([], []); return; }
    try {
      const engine = worker ??= new Worker(new URL("./terminalHighlights.worker.ts", import.meta.url), { type: "module" });
      engine.onmessage = (event: MessageEvent<HighlightReply>) => {
        if (engine !== worker) return;
        window.clearTimeout(deadline);
        deadline = undefined;
        engine.onmessage = null;
        if ("error" in event.data) fail(event.data.error);
        else if (dirty) schedule(); // Old offsets no longer identify the same cells.
        else paint(lines, event.data.matches);
        // The live worker's error listeners can share this closure.
        lines.length = 0;
      };
      engine.onerror = event => { event.preventDefault(); if (engine === worker) fail(workerError); };
      engine.onmessageerror = () => { if (engine === worker) fail(workerError); };
      deadline = window.setTimeout(() => fail("강조 처리가 1.5초를 넘어 중단했습니다. 정규식을 단순하게 바꿔 다시 적용하세요."), 1500);
      engine.postMessage({ settings, lines: lines.map(line => line.text) } satisfies HighlightRequest);
    } catch { fail(workerError); }
  }

  const listeners = [
    terminal.onWriteParsed(schedule), terminal.onScroll(schedule), terminal.onResize(schedule),
    terminal.buffer.onBufferChange(() => { stop(); schedule(); }),
  ];
  return {
    update(next: TerminalHighlightSettings) {
      stop();
      settings = next.errors || next.warnings || next.rules.length ? next : null;
      schedule();
    },
    dispose() {
      settings = null;
      stop();
      for (const listener of listeners) listener.dispose();
    },
  };
}
