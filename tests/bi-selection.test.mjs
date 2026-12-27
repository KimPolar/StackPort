import { strict as assert } from "node:assert";
import { test } from "node:test";
import { selectPoint } from "../src/biSelection.ts";

const groups = ["서울", "부산", "광주", "울산", "대전"];
const pick = (current, key, ctrl = false, shift = false) => selectPoint(current, 1, groups, key, ctrl, shift);
const selected = (anchor, ...keys) => ({ id: 1, keys: new Set(keys), anchor });

test("click replaces or clears a single point and Ctrl toggles independently", () => {
  const one = pick(null, "서울");
  assert.deepEqual(one, selected("서울", "서울"));
  assert.equal(pick(one, "서울"), null);
  const two = pick(one, "광주", true);
  assert.deepEqual(two, selected("광주", "서울", "광주"));
  assert.deepEqual(pick(two, "서울"), one);
  assert.deepEqual(pick(two, "광주", true), one);
  assert.deepEqual(pick(two, "서울", true), selected("광주", "광주"));
  assert.equal(pick(one, "서울", true), null);
  assert.deepEqual(one, selected("서울", "서울"));
  assert.deepEqual(two, selected("광주", "서울", "광주"));
});

test("Shift uses the original anchor across forward, reverse and shrinking spans", () => {
  const one = pick(null, "광주", false, true);
  const forward = pick(one, "대전", false, true);
  assert.deepEqual(forward, selected("광주", "광주", "울산", "대전"));
  const reverse = pick(forward, "서울", false, true);
  assert.deepEqual(reverse, selected("광주", "서울", "부산", "광주"));
  const short = pick(reverse, "부산", false, true);
  assert.deepEqual(short, selected("광주", "부산", "광주"));
  assert.deepEqual(pick(short, "광주", false, true), one);
});

test("Ctrl+Shift adds a range and never borrows the anchor of a different chart", () => {
  const two = pick(pick(null, "서울"), "광주", true);
  const union = pick(two, "대전", true, true);
  assert.deepEqual(union, selected("광주", "서울", "광주", "울산", "대전"));
  assert.deepEqual(selectPoint(union, 2, groups, "부산", true, true), {
    id: 2, anchor: "부산", keys: new Set(["부산"]),
  });
});

test("refresh uses visible groups in their new order and resets missing anchors", () => {
  const old = selected("울산", "광주", "울산", "대전");
  const next = ["울산", "부산", "광주", "서울"];
  assert.deepEqual(selectPoint(old, 1, next, "광주", false, true), selected("울산", "울산", "부산", "광주"));
  const fewer = next.slice(1);
  assert.deepEqual(selectPoint(old, 1, fewer, "부산", false, true), selected("부산", "부산"));
  assert.deepEqual(selectPoint(old, 1, fewer, "부산", true, true), selected("부산", "부산", "광주"));
  assert.equal(selectPoint(old, 1, fewer, "광주", false, false), null);
  assert.deepEqual(old, selected("울산", "광주", "울산", "대전"));
});

test("stale events cannot select an absent mark or switch charts", () => {
  const old = selected("울산", "광주", "울산");
  assert.deepEqual(selectPoint(old, 1, ["광주"], "울산", false, true), selected("광주", "광주"));
  assert.equal(selectPoint(old, 1, [], "울산", false, false), null);
  assert.equal(selectPoint(old, 2, [], "울산", true, true), old);
  assert.equal(pick(null, "없는 그룹"), null);
});
