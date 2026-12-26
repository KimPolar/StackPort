import assert from "node:assert/strict";
import { test } from "node:test";
import {
  missingSshPrerequisite, moveSshGroupStep, readSshGroupPlan, saveSshGroupPlan,
} from "../src/sshGroupPlan.ts";

const profiles = Object.freeze([
  { id: "app", revision: 2 }, { id: "gateway", revision: 7 }, { id: "logs", revision: 1 },
]);
const plan = Object.freeze([{ id: "gateway" }, { id: "logs" }, { id: "app", after: "gateway" }]);

function useStorage(t) {
  const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const store = new Map();
  const storage = {
    getItem: key => store.get(key) ?? null,
    setItem: (key, value) => store.set(key, value),
    removeItem: key => store.delete(key),
  };
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: storage });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, "localStorage", original);
    else delete globalThis.localStorage;
  });
  return store;
}

test("the profile set identifies a saved order independently of selection order and project", t => {
  const store = useStorage(t);
  assert.equal(readSshGroupPlan("a", profiles), null);
  assert.equal(saveSshGroupPlan("a", profiles, plan), true);
  const reversed = [...profiles].reverse();
  assert.deepEqual(readSshGroupPlan("a", reversed), plan);
  assert.equal(readSshGroupPlan("b", profiles), null);
  const subset = profiles.slice(0, 2);
  assert.equal(readSshGroupPlan("a", subset), null);
  assert.equal(saveSshGroupPlan("a", subset, [plan[0], plan[2]]), true);
  assert.equal(saveSshGroupPlan("b", profiles, plan), true);
  assert.equal(saveSshGroupPlan("a", reversed, null), true);
  assert.equal(store.size, 2);
  assert.equal(readSshGroupPlan("a", profiles), null);
  assert.deepEqual(readSshGroupPlan("a", subset), [plan[0], plan[2]]);
  assert.deepEqual(readSshGroupPlan("b", profiles), plan);
});

test("only step IDs, optional prerequisite IDs and authoritative profile revisions are stored", t => {
  const store = useStorage(t);
  const extra = { host: "private.example", username: "admin", password: "secret", toJSON() { throw new Error(); } };
  const fullProfiles = profiles.map(profile => ({ ...profile, ...extra }));
  const fullSteps = plan.map(step => ({ ...step, ...extra, revision: 99 }));
  assert.equal(saveSshGroupPlan("a", fullProfiles, fullSteps), true);
  const [[key, raw]] = store;
  assert.doesNotMatch(key, /private|admin|secret/);
  assert.deepEqual(JSON.parse(raw), [
    { id: "gateway", revision: 7 }, { id: "logs", revision: 1 }, { id: "app", revision: 2, after: "gateway" },
  ]);
  assert.deepEqual(readSshGroupPlan("a", profiles), plan);
  const changed = profiles.map(profile => profile.id === "gateway" ? { ...profile, revision: 8 } : profile);
  assert.equal(readSshGroupPlan("a", changed), null);
  assert.equal(saveSshGroupPlan("a", changed, plan), true);
  assert.equal(store.size, 1);
  assert.equal(readSshGroupPlan("a", profiles), null);
  assert.deepEqual(readSshGroupPlan("a", changed), plan);
});

test("invalid profiles and malformed plans cannot overwrite a valid group", t => {
  const store = useStorage(t);
  assert.equal(saveSshGroupPlan("a", profiles, plan), true);
  for (const revision of [0, -1, 1.5, "1", NaN, Number.MAX_SAFE_INTEGER + 1]) {
    const invalid = [profiles[0], profiles[1], { id: "logs", revision }];
    assert.equal(saveSshGroupPlan("a", invalid, plan), false);
    assert.equal(readSshGroupPlan("a", invalid), null);
  }
  assert.equal(saveSshGroupPlan("", profiles, plan), false);
  assert.equal(saveSshGroupPlan("a", [...profiles, profiles[0]], null), false);
  assert.equal(saveSshGroupPlan("a", [], []), false);
  for (const invalid of [
    [], plan.slice(1), [...plan, { id: "new" }], [plan[0], plan[0], plan[2]],
    [plan[0], { id: "unknown" }, plan[2]], [plan[0], null, plan[2]],
    [plan[2], plan[1], plan[0]], [{ id: "gateway", after: "app" }, plan[1], plan[2]],
    ...["app", "unknown", "", false, null, ["gateway"]].map(after => [plan[0], plan[1], { id: "app", after }]),
  ]) {
    assert.equal(saveSshGroupPlan("a", profiles, invalid), false);
  }
  assert.equal(store.size, 1);
  assert.deepEqual(readSshGroupPlan("a", profiles), plan);
});

test("corrupt, partial, foreign or cyclic local data never loads as a usable plan", t => {
  const store = useStorage(t);
  assert.equal(saveSshGroupPlan("a", profiles, plan), true);
  const [[key, raw]] = store;
  const [gateway, logs, app] = JSON.parse(raw);
  for (const invalid of [
    "{", "null", "{}", "[]", JSON.stringify([gateway, logs]), JSON.stringify([gateway, gateway, app]),
    JSON.stringify([app, logs, gateway]), JSON.stringify([gateway, logs, { ...app, after: "app" }]),
    JSON.stringify([gateway, logs, { ...app, id: "new" }]), JSON.stringify([gateway, logs, { id: "app" }]),
    JSON.stringify([gateway, logs, { ...app, revision: "2" }]), JSON.stringify([gateway, logs, null]),
  ]) {
    store.set(key, invalid);
    assert.equal(readSshGroupPlan("a", profiles), null);
  }
});

test("read, write and deletion failures return safe results", t => {
  useStorage(t);
  assert.equal(saveSshGroupPlan("a", profiles, plan), true);
  const fail = () => { throw new Error("storage disabled"); };
  localStorage.setItem = fail;
  localStorage.removeItem = fail;
  assert.equal(saveSshGroupPlan("a", profiles, plan), false);
  assert.equal(saveSshGroupPlan("a", profiles, null), false);
  assert.deepEqual(readSshGroupPlan("a", profiles), plan);
  Object.defineProperty(globalThis, "localStorage", { get: fail });
  assert.equal(readSshGroupPlan("a", profiles), null);
  assert.equal(saveSshGroupPlan("a", profiles, null), false);
});

test("adjacent moves preserve dependencies and leave the original order unchanged", () => {
  const moved = moveSshGroupStep(plan, 2, -1);
  assert.deepEqual(moved, [plan[0], plan[2], plan[1]]);
  assert.deepEqual(moveSshGroupStep(moved, 1, 1), plan);
  assert.equal(moveSshGroupStep(moved, 1, -1), null);
  assert.equal(moveSshGroupStep(moved, 0, 1), null);
  for (const [index, offset] of [[-1, 1], [3, -1], [0, -1], [2, 1], [1.5, -1], [1, 0], [0, 2]]) {
    assert.equal(moveSshGroupStep(plan, index, offset), null);
  }
});

test("a prerequisite is satisfied only by its own opened outcome, including nonadjacent steps", () => {
  assert.equal(missingSshPrerequisite(plan, []), false);
  assert.equal(missingSshPrerequisite(plan, ["skipped"]), false);
  assert.equal(missingSshPrerequisite(plan, ["opened", "changed"]), false);
  for (const outcome of ["skipped", "changed", "stopped", "blocked", "failed"]) {
    assert.equal(missingSshPrerequisite(plan, [outcome, "opened"]), true);
    assert.equal(missingSshPrerequisite(plan, [outcome, "opened", "blocked"]), false);
  }
  const chain = [...plan, { id: "worker", after: "app" }];
  assert.equal(missingSshPrerequisite(chain, ["skipped", "opened", "blocked"]), true);
  assert.equal(missingSshPrerequisite(chain, ["opened", "skipped", "opened"]), false);
  assert.equal(missingSshPrerequisite([{ id: "app", after: "missing" }], []), true);
});
