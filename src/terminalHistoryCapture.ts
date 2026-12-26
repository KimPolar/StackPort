import type { IBuffer, IMarker, Terminal } from "@xterm/xterm";

type HistoryShell = "cmd" | "powershell" | "ssh" | "git-bash" | "wsl" | "custom";
type ReviewCommand = (command: string, sensitive: boolean) => void;
type HistoryCapture = {
  shell: HistoryShell;
  active: () => boolean;
  enabled: () => boolean;
  record: ReviewCommand;
  // An optional, independent observer for opt-in session events. Take a new
  // observer on Enter only, not when a delayed shell echo finally arrives.
  beginCommand?: () => ReviewCommand | undefined;
};

// Require a recognizable shell prompt. Do not parse login questions, program
// output or a generic line ending in a colon as a place to collect a command.
function prompt(text: string, shell: HistoryShell) {
  if (shell === "custom") return;
  if (shell === "cmd") return /^[a-z]:\\[^<>|]*>/i.exec(text)?.[0];
  if (shell === "powershell") return /^PS [a-z]:\\[^<>|]*> /i.exec(text)?.[0];
  return /^(?:(?:[\w.-]+@[\w.-]+(?::[^$#\r\n]*)?|\[[\w.-]+@[\w.-]+ [^\]\r\n]+\])?[$#] |[\w.-]+@[\w.-]+ [^%\r\n]+ % )/u.exec(text)?.[0];
}

function startOfLine(buffer: IBuffer) {
  const cursor = buffer.baseY + buffer.cursorY;
  let line = cursor;
  while (line > 0 && buffer.getLine(line)?.isWrapped) {
    line--;
    if (cursor - line > 128) return -1;
  }
  return line;
}

function visibleText(buffer: IBuffer, start: number, end: number, columns: number, cursorX?: number) {
  let text = "";
  for (let i = start; i <= end; i++) {
    const row = buffer.getLine(i);
    if (!row || row.isWrapped !== (i !== start)) return;
    let last = i === end && cursorX !== undefined ? cursorX : columns;
    if (i !== end && row.getCell(columns - 1)?.getCode() === 0 &&
        buffer.getLine(i + 1)?.getCell(0)?.getWidth() === 2) last--;
    for (let x = 0; x < last; x++) {
      const cell = row.getCell(x);
      if (!cell || cell.isInvisible()) return;
    }
    text += row.translateToString(i === end && cursorX === undefined, 0, last);
    if (text.length > 8192) return;
  }
  return text;
}

// Re-check the displayed input line immediately before a history replay. The
// server can change it while the history or PROD confirmation dialog is open.
export function historyPromptReady(terminal: Terminal, shell: HistoryShell): boolean {
  const buffer = terminal.buffer.active;
  if (buffer.type !== "normal" || terminal.modes.mouseTrackingMode !== "none") return false;
  const cursor = buffer.baseY + buffer.cursorY;
  const start = startOfLine(buffer);
  const row = buffer.getLine(cursor);
  if (!row || start < 0 || buffer.getLine(cursor + 1)?.isWrapped ||
      row.translateToString(true, buffer.cursorX).trim()) return false;
  try {
    const prefix = visibleText(buffer, start, cursor, terminal.cols, buffer.cursorX);
    return !!prefix && prompt(prefix, shell) === prefix;
  } finally {
    /(?:)/.test("");
  }
}

// Track only the location of an Enter event, never the characters typed or the
// terminal input stream. Wait for the shell's echo to finish the displayed line.
// In particular, a slow SSH echo can still be missing at the time of Enter.
export function bindTerminalHistory(terminal: Terminal, options: HistoryCapture) {
  let pending: {
    marker: IMarker; prefix: string; pasteVersion: number;
    forHistory: boolean; review?: ReviewCommand;
  } | null = null;
  // A second Enter, resize or delayed echo must not drop a sensitive-paste flag.
  // Keep counters only, and acknowledge a paste once its displayed line is read.
  let sensitivePastes = 0;
  let acknowledged = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;

  function cancel() {
    clearTimeout(timer);
    pending?.marker.dispose();
    pending = null;
  }

  function submitted() {
    if (!pending) return;
    const { marker, prefix, pasteVersion, forHistory, review } = pending;
    const buffer = terminal.buffer.active;
    if (marker.isDisposed || buffer.type !== "normal" || (!review && !options.enabled())) { cancel(); return; }
    const start = marker.line;
    const cursor = buffer.baseY + buffer.cursorY;
    if (cursor <= start) return;
    let end = start;
    while (end < cursor && buffer.getLine(end + 1)?.isWrapped) {
      end++;
      if (end - start > 128) { cancel(); return; }
    }
    if (end === cursor) return;
    cancel();
    try {
      const line = visibleText(buffer, start, end, terminal.cols);
      if (!line?.startsWith(prefix) || prompt(line, options.shell) !== prefix) return;
      const command = line.slice(prefix.length).replace(/ +$/, "");
      if (command) {
        const sensitive = sensitivePastes !== acknowledged;
        if (forHistory && options.enabled()) options.record(command, sensitive);
        review?.(command, sensitive);
        acknowledged = pasteVersion;
      }
    } finally {
      // RegExp.input can otherwise retain a complete, unredacted screen line.
      /(?:)/.test("");
    }
  }

  // xterm.input from a detached view has no local DOM key event. Both views
  // use the owner buffer for prompt checks and the subsequent shell echo.
  function beginEnter() {
    cancel();
    const buffer = terminal.buffer.active;
    if (!options.active() || buffer.type !== "normal" ||
        terminal.modes.mouseTrackingMode !== "none") return;
    const forHistory = options.enabled();
    const review = options.beginCommand?.();
    if (!forHistory && !review) return;
    const start = startOfLine(buffer);
    if (start < 0) return;
    const cursor = buffer.baseY + buffer.cursorY;
    try {
      const line = visibleText(buffer, start, cursor, terminal.cols);
      const prefix = line && prompt(line, options.shell);
      if (!prefix) return;
      // Strings returned by a regular expression can share the underlying line.
      const marker = terminal.registerMarker(start - cursor);
      if (!marker || marker.isDisposed) return;
      pending = { marker, prefix: Array.from(prefix).join(""), pasteVersion: sensitivePastes, forHistory, review };
      timer = setTimeout(cancel, 5000);
    } finally {
      /(?:)/.test("");
    }
  }
  const enter = terminal.onKey(({ domEvent, key }) => {
    if (domEvent.key === "Enter" && key === "\r" && !domEvent.isComposing && !domEvent.repeat) beginEnter();
  });
  const feed = terminal.onLineFeed(submitted);
  const parsed = terminal.onWriteParsed(submitted);
  const resize = terminal.onResize(cancel);
  const screen = terminal.buffer.onBufferChange(cancel);
  return {
    cancel,
    beginEnter,
    cancelHistory() {
      if (pending?.review) pending.forHistory = false;
      else cancel();
    },
    markSensitive() {
      const version = ++sensitivePastes;
      // A rejected atomic write sent nothing. It cannot invalidate a previous
      // sensitive paste or a later one still queued for this prompt.
      return () => {
        if (sensitivePastes === version && acknowledged === version - 1) acknowledged = version;
      };
    },
    dispose() {
      cancel();
      enter.dispose();
      feed.dispose();
      parsed.dispose();
      resize.dispose();
      screen.dispose();
    },
  };
}
