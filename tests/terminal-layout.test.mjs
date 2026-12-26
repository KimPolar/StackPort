import assert from "node:assert/strict";
import { test } from "node:test";
import { activateTerminal, arrangeTerminals, reconcileTerminals, replaceTerminal, restoreTerminalGrid, saveTerminalGrid } from "../src/terminalLayout.ts";

const ids = ["one", "two", "three", "four", "five"];

test("restart keeps the pane order and ratios, never runtime IDs, zoom or a filtered SSH session", () => {
  const ratios = { width: 65, height: 40 };
  const tabs = ids.map((id, i) => ({ id, number: i + 1 }));
  const grid = replaceTerminal(arrangeTerminals("grid", ids, "one"), "one", "three");
  const allowed = tabs.filter(({ id }) => id !== "two");
  const saved = saveTerminalGrid({ ...grid, zoomed: true }, allowed, ratios);
  assert.deepEqual(saved, { active_number: 3, grid: { mode: "grid", slots: [3, 1, 4], ...ratios } });
  const restored = restoreTerminalGrid(allowed.map(({ number }) => ({ number, id: "new-" + number })), saved.active_number, saved.grid);
  assert.deepEqual(restored, { slots: ["new-3", "new-1", "new-4"], activeId: "new-3", mode: "grid", zoomed: false });
  assert.deepEqual(activateTerminal(restored, "new-5").slots, ["new-3", "new-1", "new-4", "new-5"]);
  assert.deepEqual(saveTerminalGrid(grid, [tabs[0], tabs[1], tabs[4]], ratios),
    { active_number: 1, grid: { mode: "side", slots: [2, 1], ...ratios } });
  assert.deepEqual(saveTerminalGrid(grid, [tabs[0]], ratios), { active_number: 1 });
  assert.deepEqual(saveTerminalGrid(grid, [], ratios), { active_number: null });
  assert.equal(restoreTerminalGrid(tabs, 3).mode, "single");
});

test("splits keep the current tab and moving the tab strip does not shift panes", () => {
  const grid = arrangeTerminals("grid", ids, "five");
  assert.deepEqual(grid.slots, ["one", "two", "three", "five"]);
  const moved = activateTerminal(grid, "two");
  assert.equal(moved.activeId, "two");
  assert.equal(moved.slots, grid.slots);
  assert.equal(reconcileTerminals(moved, ids.toReversed()), moved);
  assert.deepEqual(activateTerminal(moved, "four").slots, ["one", "four", "three", "five"]);
  const three = arrangeTerminals("grid", ids.slice(0, 3), "two");
  assert.deepEqual(activateTerminal(three, "four").slots, ids.slice(0, 4));
});

test("pane swap, zoom and SSH recovery follow session identity without losing the foreground", () => {
  const layout = { ...arrangeTerminals("side", ids, "one"), zoomed: true };
  const swapped = replaceTerminal(layout, "one", "two");
  assert.deepEqual(swapped, { mode: "side", slots: ["two", "one"], activeId: "two", zoomed: true });
  const background = replaceTerminal(swapped, "one", "new-one");
  assert.equal(background.activeId, "two");
  assert.deepEqual(background.slots, ["two", "new-one"]);
  const foreground = replaceTerminal(background, "two", "new-two");
  assert.equal(foreground.activeId, "new-two");
  assert.deepEqual(foreground.slots, ["new-two", "new-one"]);
  assert.equal(replaceTerminal(foreground, "hidden", "new-hidden"), foreground);
  assert.equal(activateTerminal(foreground, "one").zoomed, true);
});

test("closing a pane fills its slot without taking focus or duplicating a session", () => {
  const layout = arrangeTerminals("grid", ids, "three");
  const filled = reconcileTerminals(layout, ids.filter(id => id !== "two"));
  assert.deepEqual(filled.slots, ["one", "five", "three", "four"]);
  assert.equal(filled.activeId, "three");
  const reduced = reconcileTerminals({ ...filled, zoomed: true }, ["one", "four", "five"]);
  assert.equal(reduced.zoomed, false);
  assert.equal(reduced.mode, "grid");
  assert.deepEqual(reduced.slots, ["one", "five", "four"]);
  assert.equal(reconcileTerminals(reduced, ["one", "four"]).mode, "side");
  assert.equal(reconcileTerminals(reduced, ["one"]).mode, "single");
  assert.deepEqual(reconcileTerminals(layout, []), { mode: "single", activeId: "", slots: [], zoomed: false });
});

test("any combination of successful closes leaves only distinct, open panes", () => {
  for (const mode of ["single", "side", "stack", "grid"]) {
    for (const active of ids) for (let mask = 0; mask < 1 << ids.length; mask++) {
      const live = ids.filter((_, i) => mask & (1 << i));
      const layout = reconcileTerminals(arrangeTerminals(mode, ids, active), live);
      assert.equal(layout.slots.length, Math.min(mode === "grid" ? 4 : mode === "single" ? 1 : 2, live.length));
      assert.equal(new Set(layout.slots).size, layout.slots.length);
      assert.ok(layout.slots.every(id => live.includes(id)));
      if (live.includes(active)) assert.equal(layout.activeId, active);
      if (live.length) assert.ok(layout.slots.includes(layout.activeId));
      assert.equal(reconcileTerminals(layout, live), layout);
    }
  }
});
