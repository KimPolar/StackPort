import { strict as assert } from "node:assert";
import { test } from "node:test";
import {
  age, cacheLifetime, classifyReply, DatasetFlight, deadlines, expire, preparedRead, remember, reuse, showReading,
} from "../src/biRefresh.ts";

const now = ms => ({ wall: 1720000000000 + ms, tick: ms + 800 });
const sample = (scope, t = 0) => ({
  data: { scope, captured: now(t).wall, rows: [[1]] }, measured: now(t).tick,
});
const full = sample("dataset");
const page = sample("page");
const cached = () => cacheLifetime(showReading(full), 60, 0, now(1000));

test("only opted-in full results can be recalled, without retiming, until the original deadline", () => {
  for (const scope of ["page", "selected"]) {
    const copy = sample(scope, 2000);
    const off = showReading(copy, showReading(full));
    assert.equal(reuse(off, now(3000)).current, copy);
    const enabled = cacheLifetime(showReading(copy), 60, 0, now(3000));
    assert.equal(enabled.cached, undefined);
    const first = showReading(copy, cached());
    const restored = reuse(first, now(59999));
    assert.equal(restored.current, full);
    assert.ok(restored.reused);
    assert.equal(age(restored.current, now(59999)), 59999);
    assert.equal(expire(restored, 0, now(60000)).stale, true);
    assert.equal(reuse(first, now(60000)).current, copy);
    assert.equal(reuse(first, now(60000)).cached, undefined);
    assert.equal(cacheLifetime(first, 900, 0, now(60000)).cached, undefined);
    assert.equal(cacheLifetime(restored, 900, 0, now(60000)).cached, undefined);
  }
});

test("cache cannot survive disable, invalid lifetime, sleep, clock rollback or a shorter deadline", () => {
  const previous = showReading(page, cached());
  for (const seconds of [0, -1, 10, 3600, NaN]) {
    const off = cacheLifetime(previous, seconds, 0, now(3000));
    assert.equal(off.ttl, 0);
    assert.equal(cacheLifetime(off, 60, 0, now(4000)).cached, undefined);
  }
  const extended = cacheLifetime(previous, 300, 0, now(10000));
  assert.equal(extended.cached, full);
  assert.equal(cacheLifetime(extended, 60, 0, now(80000)).cached, undefined);
  for (const time of [{ ...now(1), wall: now(60000).wall }, { ...now(1), tick: now(60000).tick },
    { ...now(10), wall: now(-1).wall }, { ...now(10), tick: now(-1).tick }]) {
    assert.equal(reuse(previous, time).cached, undefined);
  }
});

test("a full requery replaces the cached snapshot and clears the stale and reused flags", () => {
  const old = reuse(showReading(page, cached()), now(5000));
  const stale = expire(old, 0, now(60001));
  assert.equal(stale.current, full);
  assert.equal(stale.cached, undefined);
  const fresh = sample("dataset", 75000);
  const updated = showReading(fresh, stale);
  assert.equal(updated.ttl, 60);
  assert.equal(updated.stale, false);
  assert.equal(updated.reused, false);
  assert.equal(reuse(showReading(page, updated), now(78000)).current, fresh);
});

test("a missed automatic refresh turns stale after the 10 s query allowance; static data ages separately", () => {
  const result = showReading(full);
  assert.equal(deadlines(result, 15, now(1000)).current, 24000);
  assert.equal(expire(result, 15, now(24999)), result);
  const stale = expire(result, 15, now(25000));
  assert.ok(stale.stale);
  assert.equal(deadlines(stale, 15, now(26000)).current, Infinity);
  assert.equal(expire(showReading(page), 15, now(25000)).stale, false);
  assert.equal(expire(showReading(page), 0, now(300000)).stale, true);
  assert.equal(expire(result, 0, now(300000)).stale, true);
  assert.equal(expire(cached(), 15, now(26000)).cached, undefined);
  assert.equal(expire(showReading(page, cached()), 0, now(60000)).stale, false);
});

test("recent attempts have bounded newest-first history and cancellation intent is not confirmation", () => {
  let history = [];
  for (let i = 0; i < 42; i++) history = remember(history, { at: i });
  assert.deepEqual(history.map(item => item.at), [41, 40, 39, 38, 37, 36, 35, 34]);
  assert.equal(classifyReply("completed", true), "discarded");
  assert.equal(classifyReply("cancelled", true), "cancelled");
  assert.equal(classifyReply("timed_out", true), "timed_out");
  assert.equal(classifyReply("parameters_required", false), "failed");
  assert.equal(classifyReply("completed", false), "completed");
});

test("simultaneous callers join one operation; independent dashboards never share work", async () => {
  const a = new DatasetFlight();
  const b = new DatasetFlight();
  const held = Promise.withResolvers();
  let count = 0;
  const read = async () => { count++; return held.promise; };
  const joined = a.run(read);
  assert.equal(a.run(read), joined);
  const separate = b.run(read);
  assert.notEqual(separate, joined);
  await Promise.resolve();
  assert.equal(count, 2);
  held.resolve();
  await Promise.all([joined, separate]);
  assert.equal(a.busy, false);
  await assert.rejects(a.run(async () => { throw Error("failed"); }), /failed/);
  await a.run(read);
  assert.equal(count, 3);
});

test("a pending native token is always claimed even if cancellation itself fails", async () => {
  const token = Promise.withResolvers();
  const group = new DatasetFlight();
  const events = [];
  const read = group.run(signal => preparedRead(signal, () => token.promise,
    async id => { events.push("stop " + id); throw Error("bridge"); },
    async id => { events.push("read " + id); }));
  await Promise.resolve();
  group.cancel();
  token.resolve("one");
  await read;
  assert.deepEqual(events, ["stop one", "read one"]);
});

test("cancellation after token preparation is idempotent and teardown isolates late responses", async () => {
  const group = new DatasetFlight();
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const next = Promise.withResolvers();
  const cancelled = [];
  const old = group.run(signal => preparedRead(signal, async () => "old",
    async id => cancelled.push(id), async () => {
      started.resolve();
      await finish.promise;
      assert.equal(group.owns(signal), false);
    }));
  await started.promise;
  group.cancel();
  group.dispose();
  const pending = group.run(() => next.promise);
  finish.resolve();
  await old;
  assert.deepEqual(cancelled, ["old"]);
  assert.equal(group.busy, true);
  next.resolve();
  await pending;
  assert.equal(group.busy, false);
});
