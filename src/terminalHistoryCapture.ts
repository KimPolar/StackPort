import type { IBuffer, IMarker, Terminal } from "@xterm/xterm";

type HistoryShell = "cmd" | "powershell" | "ssh";
type HistoryCapture = {
  shell: HistoryShell;
  active: () => boolean;
  enabled: () => boolean;
  record: (command: string, sensitive: boolean) => void;
};

// Require a recognizable shell prompt. Do not parse login questions, program
// output or a generic line ending in a colon as a place to collect a command.
function prompt(text: string, shell: HistoryShell) {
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

function visibleText(buffer: IBuffer, start: number, end: number, columns: number) {
  let text = "";
  for (let i = start; i <= end; i++) {
    const row = buffer.getLine(i);
    if (!row || row.isWrapped !== (i !== start)) return;
    let last = columns;
    if (i !== end && row.getCell(columns - 1)?.getCode() === 0 &&
        buffer.getLine(i + 1)?.getCell(0)?.getWidth() === 2) last--;
    for (let x = 0; x < last; x++) {
      const cell = row.getCell(x);
      if (!cell || cell.isInvisible()) return;
    }
    text += row.translateToString(i === end, 0, last);
    if (text.length > 8192) return;
  }
  return text;
}

// Track only the location of an Enter event, never the characters typed or the
// terminal input stream. Wait for the shell's echo to finish the displayed line.
// In particular, a slow SSH echo can still be missing at the time of Enter.
export function bindTerminalHistory(terminal: Terminal, options: HistoryCapture) {
  let pending: { marker: IMarker; prefix: string; sensitive: boolean } | null = null;
  let sensitive = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  function cancel() {
    clearTimeout(timer);
    pending?.marker.dispose();
    pending = null;
  }

  function submitted() {
    if (!pending) return;
    const { marker, prefix, sensitive: mask } = pending;
    const buffer = terminal.buffer.active;
    if (marker.isDisposed || buffer.type !== "normal" || !options.enabled()) { cancel(); return; }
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
      if (command) options.record(command, mask);
    } finally {
      // RegExp.input can otherwise retain a complete, unredacted screen line.
      /(?:)/.test("");
    }
  }

  const enter = terminal.onKey(({ domEvent, key }) => {
    if (domEvent.key !== "Enter" || key !== "\r" || domEvent.isComposing || domEvent.repeat) return;
    cancel();
    const mask = sensitive;
    sensitive = false;
    const buffer = terminal.buffer.active;
    if (!options.enabled() || !options.active() || buffer.type !== "normal" ||
        terminal.modes.mouseTrackingMode !== "none") return;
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
      pending = { marker, prefix: Array.from(prefix).join(""), sensitive: mask };
      timer = setTimeout(cancel, 5000);
    } finally {
      /(?:)/.test("");
    }
  });
  const feed = terminal.onLineFeed(submitted);
  const parsed = terminal.onWriteParsed(submitted);
  const resize = terminal.onResize(cancel);
  const screen = terminal.buffer.onBufferChange(cancel);
  return {
    cancel,
    markSensitive() { sensitive = true; },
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
