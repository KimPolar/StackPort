import { useEffect, useRef, useState, type CSSProperties } from "react";
import { CircleStop, PanelTopClose, TerminalSquare } from "lucide-react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { applyColorScheme } from "./appearance";
import { displayOptions, terminalLigatureRanges, terminalPalette } from "./terminalAppearance";
import { bindTerminalClipboard } from "./terminalClipboard";
import { terminalChannel, type FromWindow, type MirrorView, type ToWindow } from "./terminalMirror";
import { reviewTerminalPaste, type TerminalPasteReview } from "./terminalPaste";
import { TerminalPasteDialog } from "./TerminalPasteDialog";
import { WindowFullscreen } from "./WindowFullscreen";
import "@xterm/xterm/css/xterm.css";
import "./terminalDisplay.css";
import "./terminalWindow.css";

// The owner's parser answers device queries. Consuming the queries here leaves
// genuine keyboard sequences (including keys that look like replies) intact.
function suppressDeviceReplies(terminal: Terminal) {
  for (const id of [
    { final: "c" }, { prefix: ">", final: "c" }, { final: "n" }, { prefix: "?", final: "n" },
    { intermediates: "$", final: "p" }, { prefix: "?", intermediates: "$", final: "p" }, { final: "t" },
  ]) terminal.parser.registerCsiHandler(id, () => true);
  terminal.parser.registerDcsHandler({ intermediates: "$", final: "q" }, () => true);
  for (const code of [4, 10, 11, 12]) terminal.parser.registerOscHandler(code, text => text.includes("?"));
}

export function DetachedTerminal({ token }: { token: string }) {
  const container = useRef<HTMLDivElement>(null);
  const channel = useRef<BroadcastChannel | null>(null);
  const [view, setView] = useState<MirrorView | null>(null);
  const [review, setReview] = useState<TerminalPasteReview | null>(null);
  const [error, setError] = useState("");
  const finishPaste = useRef<(confirmed: boolean) => void>(() => {});

  useEffect(() => {
    const host = container.current!;
    const port = terminalChannel(token);
    channel.current = port;
    let current: MirrorView;
    let terminal: Terminal | undefined;
    let observer: ResizeObserver | undefined;
    let unbind: (() => void) | undefined;
    let ready = false;
    let disposed = false;
    let pending = "";
    let joiner: number | undefined;
    let enter = false;
    const addon = new FitAddon();
    function post(message: FromWindow) {
      if (!disposed) port.postMessage(message);
    }
    const available = () => !disposed && ready && !current.ended && !pending;
    function paste(text: string) {
      if (!text || !available()) return;
      const risk = reviewTerminalPaste(text, current.environment === "PROD", false, current.input.confirmEveryPaste);
      if (risk) {
        pending = text;
        post({ type: "review", open: true });
        setReview(risk);
      } else post({ type: "paste", text, confirmed: false });
    }
    finishPaste.current = confirmed => {
      const text = pending;
      pending = "";
      setReview(null);
      post({ type: "review", open: false });
      if (confirmed && text && available()) post({ type: "paste", text, confirmed: true });
      requestAnimationFrame(() => { if (available()) terminal?.focus(); });
    };
    function fit() {
      if (ready && !disposed && host.clientWidth > 0 && host.clientHeight > 0) addon.fit();
    }
    function configure() {
      if (!terminal) return;
      const settings = current.appearance;
      terminal.options = { ...displayOptions(settings, terminalPalette(settings.palette, current.scheme)),
        disableStdin: !ready || current.ended };
      if (settings.ligatures && joiner === undefined) joiner = terminal.registerCharacterJoiner(terminalLigatureRanges);
      if (!settings.ligatures && joiner !== undefined) { terminal.deregisterCharacterJoiner(joiner); joiner = undefined; }
      fit();
    }
    function start(rows: number, cols: number) {
      const settings = current.appearance;
      const emulator = new Terminal({
        ...displayOptions(settings, terminalPalette(settings.palette, current.scheme)),
        cols, rows, scrollback: settings.scrollback, allowProposedApi: true, disableStdin: true,
        windowsPty: current.conpty ? { backend: "conpty" } : undefined,
      });
      emulator.loadAddon(addon);
      suppressDeviceReplies(emulator);
      emulator.open(host);
      host.querySelector(".xterm-helper-textarea")?.setAttribute("aria-label", "터미널 입력");
      emulator.onKey(({ key, domEvent }) => {
        enter = key === "\r" && domEvent.key === "Enter" && !domEvent.isComposing && !domEvent.repeat;
      });
      emulator.onData(value => {
        if (available()) post({ type: "input", value, binary: false, enter: enter && value === "\r" });
        enter = false;
      });
      emulator.onBinary(value => {
        if (available()) post({ type: "input", value, binary: true, enter: false });
      });
      emulator.onResize(({ cols, rows }) => { if (ready) post({ type: "resize", cols, rows }); });
      unbind = bindTerminalClipboard(host, emulator, { active: () => ready && !disposed, settings: () => current.input, paste, error: setError });
      observer = new ResizeObserver(fit);
      observer.observe(host);
      return emulator;
    }
    port.onmessage = ({ data }: MessageEvent<ToWindow>) => {
      if (disposed) return;
      if (data.type === "view") {
        current = data.view;
        setView(current);
        applyColorScheme(current.scheme);
        if (current.ended && pending) finishPaste.current(false);
        if (current.ended) terminal?.write("\x1b[?25l");
        configure();
      } else if (data.type === "screen") {
        ready = false;
        if (terminal) {
          terminal.options.disableStdin = true;
          terminal.reset();
          terminal.resize(data.cols, data.rows);
        } else terminal = start(data.rows, data.cols);
        terminal.write(data.text, () => {
          if (disposed) return;
          ready = true;
          configure();
          if (current.ended) terminal?.write("\x1b[?25l");
          post({ type: "ack" });
          if (!document.querySelector("dialog[open]")) terminal?.focus();
        });
      } else if (data.type === "output") {
        terminal?.write(data.data, () => post({ type: "ack" }));
      }
    };
    // Skip React's development-only mount, otherwise two ready events race.
    queueMicrotask(() => post({ type: "ready" }));
    return () => {
      disposed = true;
      pending = "";
      channel.current = null;
      port.close();
      observer?.disconnect();
      unbind?.();
      terminal?.dispose();
    };
  }, [token]);

  const colors = view && terminalPalette(view.appearance.palette, view.scheme);
  return <main className="detached-terminal" style={colors ? {
    "--terminal-background": colors.background, "--terminal-foreground": colors.foreground,
  } as CSSProperties : undefined}>
    <header>
      <TerminalSquare size={17} aria-hidden />
      <strong title={view?.name}>{view?.name ?? "터미널을 불러오는 중…"}</strong>
      {view?.environment && <span className={"environment " + view.environment.toLowerCase()}>{view.environment}</span>}
      <WindowFullscreen onError={setError} />
      <button type="button" className="secondary small" title="현재 세션을 유지하고 원래 탭으로 복귀"
        onClick={() => channel.current?.postMessage({ type: "return" })}>
        <PanelTopClose size={15} aria-hidden /> 탭으로 복귀
      </button>
    </header>
    {view?.status && <div className="terminal-exit" role="status"><CircleStop size={15} aria-hidden />{view.status}</div>}
    {(error || view?.error) && <div className="terminal-error" role="alert">{error || view?.error}</div>}
    <div className="terminal-screen" data-ligatures={view?.appearance.ligatures} ref={container} />
    {view && review && <TerminalPasteDialog target={view.name} review={review} initialDelay={view.input.pasteDelay}
      onClose={() => finishPaste.current(false)} onConfirm={() => finishPaste.current(true)} />}
  </main>;
}
