export const workspaceToolIds = ["workspace", "terminal", "files", "rdp", "network", "models"] as const;
export type WorkspacePage = typeof workspaceToolIds[number];
export type ToolPreferences = {
  order: WorkspacePage[];
  hidden: WorkspacePage[];
  startup: "restore" | WorkspacePage;
};

export const defaultToolPreferences: ToolPreferences = {
  order: [...workspaceToolIds], hidden: [], startup: "restore",
};
const storageKey = "stackport.tools.v1";

function knownTool(id: unknown): id is WorkspacePage {
  return workspaceToolIds.some(tool => tool === id);
}

export function parseToolPreferences(raw: string | null): ToolPreferences {
  if (!raw) return defaultToolPreferences;
  let stored;
  try { stored = JSON.parse(raw); } catch { return defaultToolPreferences; }
  if (!Array.isArray(stored?.order) || !Array.isArray(stored.hidden)) return defaultToolPreferences;
  // Keep the order of known tools, and surface new tools added by an upgrade.
  const order = [...new Set<WorkspacePage>([...stored.order.filter(knownTool), ...workspaceToolIds])];
  const hidden = order.filter(id => stored.hidden.includes(id));
  return {
    order,
    hidden: hidden.length < order.length ? hidden : [],
    startup: knownTool(stored.startup) ? stored.startup : "restore",
  };
}

export function readToolPreferences(): ToolPreferences {
  try { return parseToolPreferences(window.localStorage.getItem(storageKey)); }
  catch { return defaultToolPreferences; }
}

export function saveToolPreferences(value: ToolPreferences): boolean {
  try {
    window.localStorage.setItem(storageKey, JSON.stringify(value));
    return true;
  } catch { return false; }
}

export function subscribeToolPreferences(update: (value: ToolPreferences) => void) {
  let storage: Storage;
  try { storage = window.localStorage; } catch { return () => {}; }
  function changed(event: StorageEvent) {
    if (event.storageArea === storage && (event.key === storageKey || event.key === null)) {
      update(parseToolPreferences(event.newValue));
    }
  }
  window.addEventListener("storage", changed);
  return () => window.removeEventListener("storage", changed);
}

export function moveTool(value: ToolPreferences, id: WorkspacePage, offset: number): ToolPreferences {
  const index = value.order.indexOf(id);
  const next = index + offset;
  if (index < 0 || !Number.isInteger(offset) || !offset || next < 0 || next >= value.order.length) return value;
  const order = [...value.order];
  order.splice(index, 1);
  order.splice(next, 0, id);
  return { ...value, order };
}

export function toggleTool(value: ToolPreferences, id: WorkspacePage): ToolPreferences {
  if (value.hidden.includes(id)) return { ...value, hidden: value.hidden.filter(tool => tool !== id) };
  if (value.order.length - value.hidden.length <= 1) return value;
  return { ...value, hidden: [...value.hidden, id] };
}

// Hidden tools still work through explicit user actions. When adding panes,
// fill them with preferred tools first and only use others for leftover slots.
export function suggestedTools(value: ToolPreferences, inUse: WorkspacePage[]) {
  const available = value.order.filter(id => !inUse.includes(id));
  const hidden = (id: WorkspacePage) => value.hidden.includes(id);
  return [...available.filter(id => !hidden(id)), ...available.filter(hidden)];
}
