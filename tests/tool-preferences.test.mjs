import test from "node:test";
import assert from "node:assert/strict";
import {
  defaultToolPreferences as base, parseToolPreferences, moveTool, toggleTool, suggestedTools,
  readToolPreferences, saveToolPreferences, subscribeToolPreferences,
} from "../src/toolPreferences.ts";
import { paneTools, splitPane, startupLayout, toolPane } from "../src/WorkspaceLayout.ts";

test("tool settings repair duplicates and surface new tools after an upgrade", () => {
  const parse = value => parseToolPreferences(JSON.stringify(value));
  for (const input of [undefined, null, {}, 42, { order: "bad" }]) assert.deepEqual(parse(input), base);
  assert.deepEqual(parseToolPreferences("{"), base);
  assert.deepEqual(parse({ order: ["files", "files", "invalid", 5, "terminal"], hidden: ["rdp", "unknown", "rdp"], startup: "shell" }),
    { order: ["files", "terminal", "workspace", "rdp", "network", "models"], hidden: ["rdp"], startup: "restore" });
  assert.deepEqual(parse({ ...base, hidden: base.order }), base);
});

test("hiding a tool preserves order and the startup choice and never hides the last one", () => {
  const chosen = { ...base, startup: "terminal" };
  const moved = moveTool(chosen, "files", -2);
  assert.deepEqual(moved.order, ["files", "workspace", "terminal", "rdp", "network", "models"]);
  assert.equal(moveTool(moved, "files", -1), moved);
  assert.equal(moveTool(moved, "models", 1), moved);
  const reduced = base.order.reduce(toggleTool, moved);
  assert.equal(reduced.hidden.length, base.order.length - 1);
  assert.equal(reduced.startup, "terminal");
  assert.equal(toggleTool(reduced, "models"), reduced);
  assert.deepEqual(toggleTool(toggleTool(chosen, "terminal"), "terminal"), chosen);
  assert.equal(base.order[0], "workspace");
  assert.deepEqual(base.hidden, []);
});

test("split suggestions prefer visible tools without duplicating existing panes", () => {
  const value = toggleTool(moveTool(base, "network", -3), "terminal");
  assert.deepEqual(suggestedTools(value, ["workspace", "rdp"]), ["network", "files", "models", "terminal"]);
  assert.deepEqual(suggestedTools(base, ["workspace"]), base.order.slice(1));
  assert.deepEqual(suggestedTools(base, ["files"]).slice(0, 2), ["workspace", "terminal"]);
});

test("a startup override swaps a secondary pane without losing nested layout or changing the source", () => {
  const bottom = { ...splitPane(3, "side", toolPane("files"), toolPane("network")), size: 42 };
  const layout = { ...splitPane(1, "stack", toolPane("models"), bottom), size: 63 };
  assert.equal(startupLayout(layout, "restore"), layout);
  assert.equal(startupLayout(layout, "models"), layout);
  assert.deepEqual(startupLayout(layout, "network"),
    { ...layout, first: toolPane("network"), second: { ...bottom, second: toolPane("models") } });
  assert.deepEqual(paneTools(startupLayout(layout, "rdp")), ["rdp", "files", "network"]);
  assert.deepEqual(paneTools(layout), ["models", "files", "network"]);
  assert.deepEqual(startupLayout(toolPane("workspace"), "terminal"), toolPane("terminal"));
});

test("local tool settings survive a restart, track external reset and tolerate unavailable storage", () => {
  const events = new EventTarget();
  const received = [];
  const data = new Map();
  const storage = { getItem: key => data.get(key), setItem: (key, value) => data.set(key, value) };
  globalThis.window = Object.assign(events, { localStorage: storage });
  try {
    const value = toggleTool({ ...base, startup: "network" }, "rdp");
    assert.equal(saveToolPreferences(value), true);
    assert.deepEqual(readToolPreferences(), value);
    const unsubscribe = subscribeToolPreferences(settings => received.push(settings));
    const send = (key, newValue) => events.dispatchEvent(Object.assign(new Event("storage"), { storageArea: storage, key, newValue }));
    send("other", "stale");
    send(...data.entries().next().value);
    send(null, null);
    unsubscribe();
    send(null, null);
    assert.deepEqual(received, [value, base]);
    Object.defineProperty(events, "localStorage", { get() { throw new Error("disabled"); } });
    assert.equal(saveToolPreferences(value), false);
    assert.deepEqual(readToolPreferences(), base);
  } finally { delete globalThis.window; }
});
