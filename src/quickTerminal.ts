type Key = Pick<KeyboardEvent, "code" | "ctrlKey" | "shiftKey" | "altKey" | "metaKey" | "isComposing" | "defaultPrevented">;

export function quickTerminalKey(event: Key): boolean {
  return event.code === "Backquote" && event.ctrlKey && !event.altKey && !event.metaKey && !event.shiftKey
    && !event.isComposing && !event.defaultPrevented;
}

export type QuickRequest = "toggle" | "open" | "summon" | "workspace" | "quit";

// A summon from a hidden window should toggle back to the tray. The explicit
// workspace action always restores the original window, regardless of origin.
export function quickTerminalAction(request: unknown, active: boolean, fromTray: boolean, blocked: boolean) {
  if (blocked) return "ignore";
  switch (request) {
    case "workspace": return active ? "leave" : "ignore";
    case "quit": return "quit";
    case "toggle": return !active ? "enter" : fromTray ? "hide" : "leave";
    case "summon": case "open": return active ? "focus" : "enter";
    default: return "ignore";
  }
}
