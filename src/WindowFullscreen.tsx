import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Fullscreen, Shrink } from "lucide-react";

export function WindowFullscreen({ onError }: { onError: (message: string) => void }) {
  const [fullscreen, setFullscreen] = useState(false);
  const busy = useRef(false);
  const toggle = useCallback(async () => {
    if (busy.current) return;
    busy.current = true;
    try { setFullscreen(await invoke<boolean>("toggle_terminal_fullscreen")); }
    catch (error) { onError(String(error)); }
    finally { busy.current = false; }
  }, [onError]);
  useEffect(() => {
    function shortcut(event: KeyboardEvent) {
      if (event.key !== "F11" || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.isComposing
          || document.querySelector("dialog[open]")) return;
      event.preventDefault();
      event.stopPropagation();
      if (!event.repeat) void toggle();
    }
    window.addEventListener("keydown", shortcut, true);
    return () => window.removeEventListener("keydown", shortcut, true);
  }, [toggle]);
  const label = fullscreen ? "전체 화면 종료" : "전체 화면";
  const Icon = fullscreen ? Shrink : Fullscreen;
  return <button type="button" className="icon-button window-fullscreen" aria-label={label} title={label + " (F11)"}
    aria-pressed={fullscreen} aria-keyshortcuts="F11" onClick={() => void toggle()}><Icon size={16} aria-hidden /></button>;
}
