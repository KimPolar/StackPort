import type { ColorScheme } from "./appearance";
import type { TerminalAppearance } from "./terminalAppearance";
import type { TerminalInputSettings } from "./terminalInput";

// Only presentation and input preferences cross the window boundary. A launch
// descriptor can contain environment variables, paths and credentials.
export type MirrorView = {
  name: string; environment: string | null; conpty: boolean;
  appearance: TerminalAppearance; scheme: ColorScheme; input: TerminalInputSettings;
  ended: boolean; status: string; error: string;
};

export type MirrorFrame = { type: "screen"; rows: number; cols: number; text: string }
  | { type: "output"; data: string | Uint8Array };

export type ToWindow = MirrorFrame | { type: "view"; view: MirrorView };
export type FromWindow = { type: "ready" | "return" | "ack" }
  | { type: "resize"; cols: number; rows: number }
  | { type: "paste"; text: string; confirmed: boolean }
  | { type: "review"; open: boolean }
  | { type: "input"; value: string; binary: boolean; enter: boolean };

export function windowToken(hash: string) {
  return /^#terminal-window=([a-f0-9]{32})$/.exec(hash)?.[1];
}

export function terminalChannel(token: string) {
  return new BroadcastChannel("stackport-terminal-" + token);
}

// A minimized or busy WebView must never block the PTY reader. Keep only a
// bounded number of writes in flight. If the mirror falls behind, send one
// fresh screen at the next parser boundary after the outstanding writes drain.
export function createTerminalMirror(
  atBoundary: (callback: () => void) => void,
  screen: () => Extract<MirrorFrame, { type: "screen" }>,
  send: (frame: MirrorFrame) => void,
) {
  let state: "idle" | "snapshot" | "live" | "drain" | "closed" = "idle";
  const pending: number[] = [];
  let bytes = 0;
  function snapshot() {
    state = "snapshot";
    atBoundary(() => {
      if (state !== "snapshot") return;
      state = "live";
      pending.push(0);
      send(screen());
    });
  }
  return {
    start() {
      if (state === "idle") snapshot();
    },
    output(data: string | Uint8Array) {
      if (state !== "live" || !data.length) return;
      if (pending.length >= 64 || bytes >= 512 * 1024) {
        state = "drain";
        return;
      }
      const size = typeof data === "string" ? data.length * 2 : data.byteLength;
      pending.push(size);
      bytes += size;
      send({ type: "output", data });
    },
    ack() {
      bytes -= pending.shift() ?? 0;
      if (!pending.length && state === "drain") snapshot();
    },
    close() {
      state = "closed";
    },
  };
}
