import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import type { Terminal } from "@xterm/xterm";
import type { SerializeAddon } from "@xterm/addon-serialize";
import { createTerminalMirror, terminalChannel, type FromWindow, type MirrorView, type ToWindow } from "./terminalMirror";

type Link = {
  focus: () => void;
  finish: (destroy?: boolean) => void;
  update: () => void;
  output: (data: string | Uint8Array) => void;
  reviewing: boolean;
  ready: boolean;
};

type Input = Extract<FromWindow, { type: "input" | "paste" }>;

export function useTerminalWindow(
  terminal: RefObject<Terminal | null>, serializer: RefObject<SerializeAddon | null>,
  view: MirrorView, onError: (message: string) => void,
) {
  const current = useRef<Link | null>(null);
  const input = useRef<((event: Input) => void) | null>(null);
  const latest = useRef(view);
  const [detached, setDetached] = useState(false);
  useLayoutEffect(() => {
    latest.current = view;
    current.current?.update();
  }, [view]);
  useEffect(() => () => current.current?.finish(), []);

  async function open() {
    const emulator = terminal.current;
    const addon = serializer.current;
    if (current.current || !emulator || !addon) return;
    const token = crypto.randomUUID().replaceAll("-", "");
    const channel = terminalChannel(token);
    const post = (message: ToWindow) => channel.postMessage(message);
    const mirror = createTerminalMirror(
      callback => emulator.write("", callback),
      () => ({ type: "screen", rows: emulator.rows, cols: emulator.cols, text: addon.serialize() }),
      post,
    );
    let unlisten: (() => void) | undefined;
    let timeout: number | undefined;
    let opening: Promise<void> | undefined;
    function finish(destroy = true) {
      if (current.current !== link) return;
      current.current = null;
      clearTimeout(timeout);
      unlisten?.();
      mirror.close();
      channel.close();
      setDetached(false);
      if (destroy && opening) {
        void opening.then(() => invoke("close_terminal_window", { token }), () => {}).catch(() =>
          onError("분리 창을 닫지 못했습니다. 해당 창의 닫기 버튼을 사용하세요."));
      }
    }
    const link: Link = {
      finish, output: mirror.output, ready: false, reviewing: false,
      update() { if (link.ready) post({ type: "view", view: latest.current }); },
      focus() {
        void opening?.then(() => invoke("focus_terminal_window", { token })).catch(error => {
          if (current.current === link) { finish(); onError(String(error)); }
        });
      },
    };
    current.current = link;
    setDetached(true);
    channel.onmessage = ({ data }: MessageEvent<FromWindow>) => {
      if (current.current !== link) return;
      if (data.type === "return") { finish(); return; }
      if (data.type === "ready") {
        // A reload loses the child's in-flight writes. Reattach instead of
        // allowing two consumers to acknowledge the same output stream.
        if (link.ready) { finish(); return; }
        link.ready = true;
        link.update();
        mirror.start();
        return;
      }
      if (!link.ready) return;
      if (data.type === "ack") { clearTimeout(timeout); mirror.ack(); }
      if (data.type === "resize" && Number.isInteger(data.rows) && Number.isInteger(data.cols)
          && data.rows > 0 && data.rows <= 1000 && data.cols > 1 && data.cols <= 2000) {
        emulator.resize(data.cols, data.rows);
      }
      if (data.type === "review") link.reviewing = data.open;
      if ((data.type === "input" || data.type === "paste") && !link.reviewing) input.current?.(data);
    };
    try {
      unlisten = await getCurrentWindow().listen<string>("terminal-window-closed", event => {
        if (event.payload === token) finish(false);
      });
      if (current.current !== link) { unlisten(); return; }
      timeout = window.setTimeout(() => {
        finish();
        onError("분리 창이 응답하지 않아 현재 탭으로 복귀했습니다.");
      }, 20000);
      const { name, environment } = latest.current;
      opening = invoke<void>("open_terminal_window", { token, title: environment ? "[" + environment + "] " + name : name });
      await opening;
    } catch (error) {
      if (current.current === link) { finish(false); onError("터미널 창을 열 수 없습니다. " + String(error)); }
    }
  }

  return { detached, link: current, input, open, focus: () => current.current?.focus(), reattach: () => current.current?.finish() };
}
