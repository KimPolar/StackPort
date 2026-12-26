import { createContext, useContext, type KeyboardEvent } from "react";
import { defaultShortcuts, shortcutFor } from "./workspaceShortcuts";

export const ShortcutContext = createContext(defaultShortcuts);

// Capture at the owning control, before xterm or an editor handles the key.
// Hidden panes and siblings cannot consume a key meant for the focused pane.
export function useTabCycle<T extends { id: string }>(tabs: readonly T[], activeId: string | null,
  activate: (tab: T, from: EventTarget) => void, disabled = false) {
  const shortcuts = useContext(ShortcutContext);
  return (event: KeyboardEvent<HTMLElement>) => {
    const action = shortcutFor(event.nativeEvent, shortcuts);
    if ((action !== "nextTab" && action !== "previousTab") || document.querySelector("dialog[open]")) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.repeat || disabled || tabs.length < 2) return;
    const current = tabs.findIndex(tab => tab.id === activeId);
    const offset = action === "nextTab" ? 1 : -1;
    const index = current < 0 ? (offset === 1 ? 0 : tabs.length - 1) : (current + offset + tabs.length) % tabs.length;
    activate(tabs[index], event.target);
  };
}
