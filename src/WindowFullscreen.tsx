import { useCallback, useEffect, useRef, useSyncExternalStore } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Fullscreen, Shrink } from "lucide-react";

// The workspace and the modal presentation control the same native window.
// Each detached WebView has an independent copy of this module.
let active = false;
let pending: Promise<void> | undefined;
const listeners = new Set<() => void>();
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
function toggleWindow(onError: (message: string) => void) {
  if (pending) return;
  pending = invoke<boolean>("toggle_terminal_fullscreen").then(value => {
    active = value;
    for (const listener of listeners) listener();
  }).catch(error => onError(String(error))).finally(() => { pending = undefined; });
}

export function WindowFullscreen({ onError, presentation = false }: {
  onError: (message: string) => void; presentation?: boolean;
}) {
  const fullscreen = useSyncExternalStore(subscribe, () => active);
  const button = useRef<HTMLButtonElement>(null);
  const toggle = useCallback(() => toggleWindow(onError), [onError]);
  useEffect(() => {
    if (!presentation || active) return;
    return () => {
      // A user can leave presentation mode before the native resize finishes.
      const restore = () => { if (active) toggleWindow(onError); };
      if (pending) void pending.then(restore);
      else restore();
    };
  }, [presentation, onError]);
  useEffect(() => {
    function shortcut(event: KeyboardEvent) {
      if (event.key !== "F11" || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.isComposing) return;
      if (presentation ? !(event.target instanceof Element) || event.target.closest("dialog") !== button.current?.closest("dialog")
        : document.querySelector("dialog[open]")) return;
      event.preventDefault();
      event.stopPropagation();
      if (!event.repeat) toggle();
    }
    window.addEventListener("keydown", shortcut, true);
    return () => window.removeEventListener("keydown", shortcut, true);
  }, [toggle, presentation]);
  const label = fullscreen ? "전체 화면 종료" : "전체 화면";
  const Icon = fullscreen ? Shrink : Fullscreen;
  return <button ref={button} type="button" className="icon-button window-fullscreen" aria-label={label} title={label + " (F11)"}
    aria-pressed={fullscreen} aria-keyshortcuts="F11" onClick={toggle}><Icon size={16} aria-hidden /></button>;
}
