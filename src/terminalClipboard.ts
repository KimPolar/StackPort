import type { Terminal } from "@xterm/xterm";
import { mapTerminalKey, type TerminalInputSettings } from "./terminalInput";

// Use the same paste path for the browser's native paste event and explicit clipboard reads.
export function bindTerminalClipboard(host: HTMLElement, terminal: Terminal, options: {
  settings: () => TerminalInputSettings;
  active: () => boolean;
  paste: (text: string) => void;
  error: (message: string) => void;
}) {
  const events = new AbortController();
  const capture = { signal: events.signal, capture: true };
  let request = 0;
  let selecting = false;

  function available() {
    return !events.signal.aborted && options.active() && !document.querySelector("dialog[open]");
  }

  function cancelRead() {
    request++;
    selecting = false;
  }

  async function read() {
    if (!available()) return;
    terminal.focus();
    const current = ++request;
    try {
      const text = await navigator.clipboard.readText();
      if (current === request && available()) options.paste(text);
    } catch {
      if (current === request && available()) options.error("클립보드를 읽지 못했습니다. Shift+Insert로 붙여넣으세요.");
    }
  }

  async function copy() {
    if (!available() || !terminal.hasSelection()) return;
    try {
      await navigator.clipboard.writeText(terminal.getSelection());
    } catch {
      if (available()) options.error("선택한 내용을 클립보드에 복사하지 못했습니다.");
    }
  }

  host.addEventListener("paste", event => {
    event.preventDefault();
    event.stopImmediatePropagation();
    cancelRead();
    if (available()) options.paste(event.clipboardData?.getData("text/plain") ?? "");
  }, capture);

  host.addEventListener("keydown", event => {
    // Don't insert a late clipboard read after the user has already moved on to another command.
    if (!["Control", "Shift", "Alt", "Meta"].includes(event.key)) cancelRead();
    if (event.isComposing || !available()) return;
    const shortcut = event.ctrlKey && event.shiftKey && !event.altKey && !event.metaKey ? event.key.toLowerCase() : "";
    const mapped = mapTerminalKey(event, options.settings());
    if (!mapped && shortcut !== "c" && shortcut !== "v") return;
    event.preventDefault();
    event.stopImmediatePropagation();
    if (mapped) terminal.input(mapped);
    else if (!event.repeat) void (shortcut === "c" ? copy() : read());
  }, capture);

  host.addEventListener("contextmenu", event => {
    if (!options.settings().rightClickPaste || event.button !== 2 || event.shiftKey || !available()) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    // Mouse-aware full-screen programs own their right button.
    if (terminal.modes.mouseTrackingMode === "none") void read();
  }, capture);

  // A search result is an xterm selection too. Only copy intentional mouse selections.
  host.addEventListener("mousedown", event => {
    cancelRead();
    selecting = event.button === 0 && options.settings().copyOnSelect && available()
      && event.target instanceof Element && Boolean(event.target.closest(".xterm-screen"))
      && (terminal.modes.mouseTrackingMode === "none" || event.shiftKey);
  }, capture);
  document.addEventListener("mouseup", event => {
    if (selecting && event.button === 0) queueMicrotask(() => void copy());
    selecting = false;
  }, capture);
  host.addEventListener("focusout", cancelRead, capture);
  window.addEventListener("blur", cancelRead, { signal: events.signal });
  return () => events.abort();
}
