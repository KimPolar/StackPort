import type { GridMode } from "./TerminalGrid";

export type TerminalLayout = {
  mode: GridMode;
  slots: readonly string[];
  activeId: string;
  zoomed: boolean;
};

export type GridRatios = { width: number; height: number };
export type ResumeTerminalGrid = GridRatios & {
  mode: Exclude<GridMode, "single">;
  slots: number[];
};
type Numbered = { id: string; number: number };

// Only tabs already admitted by the session persistence policy have durable
// numbers here. Do not persist terminal IDs, labels, zoom or inactive shells' data.
export function saveTerminalGrid(layout: TerminalLayout, tabs: readonly Numbered[], ratios: GridRatios) {
  const byId = new Map(tabs.map(tab => [tab.id, tab.number]));
  const slots = layout.slots.flatMap(id => byId.get(id) ?? []);
  const active_number = byId.get(layout.activeId) ?? slots.at(-1) ?? tabs.at(-1)?.number ?? null;
  if (layout.mode === "single" || slots.length < 2) return { active_number };
  const grid: ResumeTerminalGrid = {
    mode: slots.length === 2 && layout.mode === "grid" ? "side" : layout.mode, slots,
    width: ratios.width, height: ratios.height,
  };
  return { active_number, grid };
}

export function restoreTerminalGrid(tabs: readonly Numbered[], active: number | null | undefined, grid?: ResumeTerminalGrid) {
  const ids = tabs.map(tab => tab.id);
  const byNumber = new Map(tabs.map(tab => [tab.number, tab.id]));
  const activeId = (active ? byNumber.get(active) : undefined) ?? ids.at(-1) ?? "";
  if (!grid) return arrangeTerminals("single", ids, activeId);
  const slots = grid.slots.flatMap(number => byNumber.get(number) ?? []);
  if (new Set(slots).size !== slots.length || !slots.includes(activeId)) return arrangeTerminals("single", ids, activeId);
  return reconcileTerminals({ mode: grid.mode, slots, activeId, zoomed: false }, ids);
}

function limit(mode: GridMode) {
  return mode === "grid" ? 4 : mode === "single" ? 1 : 2;
}

// The tab strip determines the initial order only. Pinned tabs and later
// reorders must not move a shell out from under the user's pointer.
export function arrangeTerminals(mode: GridMode, ids: readonly string[], selected: string): TerminalLayout {
  const activeId = ids.includes(selected) ? selected : ids.at(-1) ?? "";
  const slots = ids.slice(0, limit(mode));
  if (activeId && !slots.includes(activeId)) slots[slots.length - 1] = activeId;
  return reconcileTerminals({ mode, slots, activeId, zoomed: false }, ids);
}

// Reconcile once after a close (including partial bulk close), startup exit,
// or restoring tabs. Prefer a visible neighbour over a hidden session.
export function reconcileTerminals(layout: TerminalLayout, ids: readonly string[]): TerminalLayout {
  const mode = ids.length < 2 ? "single" : ids.length < 3 && layout.mode === "grid" ? "side" : layout.mode;
  const count = Math.min(ids.length, limit(mode));
  const available = new Set(ids);
  // A saved four-way layout may have lost a private session. Keep the
  // three surviving panes until a fourth session is explicitly selected.
  if (layout.mode === mode && (layout.slots.length === count || (mode === "grid" && layout.slots.length === 3)) &&
      layout.slots.every(id => available.has(id)) &&
      (count ? layout.slots.includes(layout.activeId) : !layout.activeId)) return layout;

  const missing = ids.filter(id => !layout.slots.includes(id));
  const survivors = layout.slots.filter(id => available.has(id));
  const activeId = available.has(layout.activeId) ? layout.activeId : survivors.at(-1) ?? ids.at(-1) ?? "";
  const slots = layout.slots.map(id => available.has(id) ? id : missing.shift())
    .filter((id): id is string => !!id).concat(missing).slice(0, count);
  if (activeId && !slots.includes(activeId)) slots[count - 1] = activeId;
  return { mode, activeId, slots, zoomed: mode !== "single" && layout.zoomed && activeId === layout.activeId };
}

export function activateTerminal(layout: TerminalLayout, id: string): TerminalLayout {
  if (!id || id === layout.activeId) return layout;
  if (layout.slots.includes(id)) return { ...layout, activeId: id };
  const slots = [...layout.slots];
  if (slots.length < limit(layout.mode)) slots.push(id);
  else slots[slots.indexOf(layout.activeId)] = id;
  return { ...layout, slots, activeId: id };
}

// The explicit per-pane selector swaps two visible sessions, or brings a
// hidden tab into just this slot. Recovery uses the same identity mapping
// without changing the foreground session.
export function replaceTerminal(layout: TerminalLayout, from: string, to: string): TerminalLayout {
  if (from === to || !layout.slots.includes(from)) return layout;
  const slots = layout.slots.map(id => id === from ? to : id === to ? from : id);
  return { ...layout, slots, activeId: layout.activeId === from ? to : layout.activeId === to ? from : layout.activeId };
}
