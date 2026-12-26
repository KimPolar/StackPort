import type { IDisposable, IMarker, Terminal } from "@xterm/xterm";
import { readTerminalBufferLine } from "./terminalBufferLine";
import { isTerminalReport } from "./terminalInputQueue";
import { createTerminalLogMask } from "./terminalLogMask";

export type RecordingOptions = Readonly<{ commands: boolean; controls: boolean }>;
type InputEventKind = "command" | "interrupt" | "clear";
const eventLabels = { command: "명령 제출", interrupt: "Ctrl+C", clear: "Ctrl+L" };
export type TimeLogSnapshot = Readonly<{
  status: "empty" | "recording" | "stopped" | "full";
  count: number;
  bytes: number;
  masked: number;
  options: RecordingOptions;
  eventCount: number;
  eventBytes: number;
}>;

export const emptyTimeLogSnapshot: TimeLogSnapshot = Object.freeze({
  status: "empty", count: 0, bytes: 0, masked: 0,
  options: Object.freeze({ commands: false, controls: false }),
  eventCount: 0, eventBytes: 0,
});
export type TerminalTimeLog = ReturnType<typeof createTerminalTimeLog>;

const maxBytes = 8 * 1024 * 1024;
const maxEventBytes = 2 * 1024 * 1024;
const maxLines = 20_000;
const utf8 = new TextEncoder();

// This log is scoped to one live tab. Nothing is collected before start() or
// written to storage by this object, including when the shell exits.
export function createTerminalTimeLog(terminal: Terminal, conpty: boolean) {
  const entries: string[] = [];
  const events: { at: string; type: InputEventKind }[] = [];
  const listeners = new Set<() => void>();
  let snapshot = emptyTimeLogSnapshot;
  let disposed = false;
  let notification = false;
  let feed: IDisposable | undefined;
  let marker: IMarker | undefined;
  let boundary = 0;
  let partial = false;
  let editing = false;
  let submitted = 0;
  let mask = createTerminalLogMask();
  let commandMask = createTerminalLogMask();

  function notify() {
    notification = false;
    for (const listener of listeners) listener();
  }

  function finish(status: "full" | "stopped") {
    feed?.dispose();
    feed = undefined;
    marker?.dispose();
    marker = undefined;
    snapshot = Object.freeze({ ...snapshot, status });
    notify();
  }

  function scheduleNotification() {
    // A single xterm write can finish thousands of rows. Let React update once.
    if (!notification && listeners.size) {
      notification = true;
      queueMicrotask(() => { if (notification) notify(); });
    }
  }

  function append(text: string | null) {
    if (text === null) {
      snapshot = Object.freeze({ ...snapshot, masked: snapshot.masked + 1 });
    } else {
      const entry = "[" + new Date().toISOString() + "] " + text + "\r\n";
      const bytes = snapshot.bytes + utf8.encode(entry).byteLength;
      if (bytes > maxBytes) return finish("full");
      entries.push(entry);
      snapshot = Object.freeze({ ...snapshot, count: entries.length, bytes });
      if (entries.length >= maxLines || bytes === maxBytes) return finish("full");
    }
    scheduleNotification();
  }

  function appendEvent(at: string, type: InputEventKind) {
    const entry = { at, type };
    // Both fields are ASCII literals, plus CRLF. No command text or raw bytes.
    const eventBytes = snapshot.eventBytes + JSON.stringify(entry).length + 2;
    if (eventBytes > maxEventBytes) return finish("full");
    events.push(entry);
    snapshot = Object.freeze({ ...snapshot, eventCount: events.length, eventBytes });
    if (events.length >= maxLines || eventBytes === maxEventBytes) return finish("full");
    scheduleNotification();
  }

  // Arm on Enter at a shell prompt, then validate the final displayed echo.
  // A delayed SSH echo must belong to the very same recording interval.
  function beginCommand() {
    if (!feed || !snapshot.options.commands || terminal.buffer.active.type !== "normal") return;
    const interval = feed;
    const at = new Date().toISOString();
    return (command: string, sensitive: boolean) => {
      if (feed !== interval || terminal.buffer.active.type !== "normal") return;
      if (commandMask(command) && !sensitive && command.trimStart() === command) appendEvent(at, "command");
    };
  }

  function control(type: "interrupt" | "clear") {
    if (!feed || !snapshot.options.controls || terminal.buffer.active.type !== "normal") return;
    appendEvent(new Date().toISOString(), type);
  }

  function inputText(raw = true) {
    return events.map(event => (raw ? JSON.stringify(event)
      : "[" + event.at + "] " + eventLabels[event.type]) + "\r\n").join("");
  }

  // Observe the common write path (keyboard, paste, macro and broadcast).
  // Remember only whether a line is being edited and how many echoes to omit.
  function noteInput(value: string) {
    if (!feed || terminal.buffer.active.type !== "normal" || !value || value === "\x0c" || isTerminalReport(value)) return;
    const start = value.startsWith("\x1b[200~") ? 6 : 0;
    const end = value.endsWith("\x1b[201~") ? value.length - 6 : value.length;
    for (let i = start; i < end; i++) {
      const code = value.charCodeAt(i);
      if (code === 13 || code === 10 || code === 3 || code === 4) {
        if (code === 13 && value.charCodeAt(i + 1) === 10) i++;
        submitted++;
        editing = false;
      } else {
        editing = true;
      }
    }
  }

  function nextRow(row: number) {
    marker?.dispose();
    const buffer = terminal.buffer.active;
    marker = buffer.type === "normal" ? terminal.registerMarker(row - buffer.baseY - buffer.cursorY) : undefined;
    boundary = row;
  }

  function completed(positioned = false) {
    const buffer = terminal.buffer.active;
    if (!feed || buffer.type !== "normal") return;
    // LF is observed after advancing (and possibly scrolling). A cursor
    // positioning command is observed before xterm applies the movement.
    const cursor = buffer.baseY + buffer.cursorY + Number(positioned);
    // Ignore rewrites of earlier lines. Markers follow reflow and scrollback
    // eviction; a ConPTY clear-and-repaint may remove the marker itself.
    if (marker && !marker.isDisposed) boundary = marker.line;
    else if (marker && !conpty) boundary = 0;
    else boundary = Math.min(boundary, buffer.length - 2);
    if (cursor <= boundary) return;
    const row = cursor - 1;
    const line = readTerminalBufferLine(buffer, row, terminal.cols);
    const pending = partial;
    const echo = submitted > 0 || editing;
    if (submitted) submitted--;
    partial = false;
    nextRow(cursor);
    if (!line) {
      // Never store concealed rows. Still advance the block detector on a
      // concealed PEM header so its subsequent, visible body stays private.
      let first = row;
      while (first > 0 && row - first < 31 && buffer.getLine(first)?.isWrapped) first--;
      let hidden = "";
      for (let i = first; i <= row && hidden.length <= 4095; i++) {
        hidden += buffer.getLine(i)?.translateToString(i === row) ?? "";
      }
      mask(hidden);
      return append(null);
    }
    let text = line.text;
    // ConPTY erases to the right edge using literal spaces.
    if (conpty && buffer.getLine(row)?.getCell(terminal.cols - 1)?.getCode() === 32) text = text.trimEnd();
    if (!text.trim()) return;
    // Even on excluded lines the classifier needs PEM block delimiters.
    const safe = mask(text);
    if (pending && !echo) return;
    append(echo ? null : safe);
  }

  function start(options: RecordingOptions = snapshot.options) {
    if (disposed || feed || snapshot.status === "full") return;
    const buffer = terminal.buffer.normal;
    // The cursor can be above existing output, for example after CSI A.
    // Exclude those rows and the line already being rendered at startup.
    const cursor = buffer.baseY + buffer.cursorY;
    let last = buffer.length - 1;
    while (last > cursor && !buffer.getLine(last)?.translateToString(true).trim()) last--;
    const current = buffer.getLine(last);
    partial = !!current && (current.isWrapped || current.translateToString(true).length > 0);
    nextRow(last);
    editing = false;
    submitted = 0;
    const lineFeed = terminal.onLineFeed(() => completed());
    // CMD can end a short output line with CUP to column 1 of the next
    // prompt instead of CRLF. Observe only forward moves in the normal
    // screen, without taking over cursor handling from xterm.
    const position = conpty ? terminal.parser.registerCsiHandler({ final: "H" }, params => {
      const buffer = terminal.buffer.active;
      const [row, col = 1] = params;
      if (buffer.type === "normal" && typeof row === "number" && typeof col === "number" &&
          col <= 1 && row > buffer.cursorY + 1 && row <= terminal.rows) completed(true);
      return false;
    }) : undefined;
    feed = { dispose() { lineFeed.dispose(); position?.dispose(); } };
    const policy = snapshot.count || snapshot.eventCount ? snapshot.options
      : Object.freeze({ commands: options.commands, controls: options.controls });
    snapshot = Object.freeze({ ...snapshot, options: policy, status: "recording" });
    notify();
  }

  function clear() {
    feed?.dispose();
    feed = undefined;
    marker?.dispose();
    marker = undefined;
    entries.length = 0;
    events.length = 0;
    mask = createTerminalLogMask();
    commandMask = createTerminalLogMask();
    snapshot = emptyTimeLogSnapshot;
    notify();
  }

  return {
    start, clear, noteInput, beginCommand, control, inputText,
    stop() { if (feed) finish("stopped"); },
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) {
      if (!disposed) listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    text: () => entries.join(""),
    dispose() {
      disposed = true;
      listeners.clear();
      clear();
    },
  };
}
