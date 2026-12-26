import assert from "node:assert/strict";
import { test } from "node:test";
import { resolveLink, sameTarget, sourceArgs, targetSource } from "../src/relationNavigation.ts";

const source = { engine: "sqlite", id: "db", schema: "main", table: "order", object: null };
const cell = (display, kind = "text") => ({ display, kind, truncated: false });
const origin = {
  number: 34, source, columns: ["ref", "region", "note"],
  cells: [cell("9007199254740993", "integer"), cell(""), cell("ignore")],
};
const relation = {
  id: "parent:0", schema: "main", table: 'quote"items', direction: "parent",
  columns: ["region", "ref"], target_columns: ["tenant", "id"], object: null,
};

test("relation keys follow FK ordinals, preserving empty text and exact integer precision", () => {
  const { link } = resolveLink(origin, relation);
  assert.deepEqual(link.values, [{ kind: "text", value: "" }, { kind: "integer", value: "9007199254740993" }]);
  assert.deepEqual(sourceArgs(targetSource(link)), { table: 'quote"items' });
  const { link: signed } = resolveLink({ ...origin, cells: [cell("-0.00", "real"), cell("  북부 ")] }, relation);
  assert.deepEqual(signed.values, [{ kind: "text", value: "  북부 " }, { kind: "real", value: "-0.00" }]);
});

test("incomplete or unreliable components disable the whole link without echoing the source value", () => {
  for (const value of [cell("", "null"), cell("hidden", "blob"), cell("hidden\0bad"), cell("가".repeat(1366)),
    { ...cell("hidden"), lossy_text: true }, { ...cell("hidden"), truncated: true }, undefined]) {
    const { reason, link } = resolveLink({ ...origin, cells: [value, cell("ok")] }, relation);
    assert.equal(link, undefined);
    assert.match(reason, /ref/);
    assert.doesNotMatch(reason, /hidden/);
  }
  const hidden = resolveLink({ ...origin, columns: ["region"] }, relation);
  assert.equal(hidden.link, undefined);
  assert.match(hidden.reason, /ref/);
  assert.ok(resolveLink({ ...origin, cells: [cell("🚀".repeat(1024)), cell("ok")] }, relation).link);
});

test("different keys, constraints, sources and directions never reuse a tab", () => {
  const { link } = resolveLink(origin, relation);
  const another = { ...origin, number: 83 };
  assert.ok(sameTarget(link, resolveLink(another, structuredClone(relation)).link));
  for (const patch of [{ direction: "child" }, { id: "parent:2" }, { schema: "sales" }, { table: "other" },
    { object: 19 }, { target_columns: ["tenant", "org"] }, { columns: ["region", "note"] }]) {
    assert.ok(!sameTarget(link, resolveLink(origin, { ...relation, ...patch }).link));
  }
  for (const patch of [{ engine: "postgres" }, { id: "other" }, { table: "copy" }, { schema: "other" }, { object: 1 }]) {
    assert.ok(!sameTarget(link, { ...link, source: { ...source, ...patch } }));
  }
  assert.ok(!sameTarget(link, resolveLink({ ...origin, cells: [cell("9007199254740993"), cell("")] }, relation).link));
  assert.ok(!sameTarget(link, resolveLink({ ...origin, cells: [cell("9007199254740992", "integer"), cell("")] }, relation).link));
});

test("nested reads stay on the same connection and switch to the target database or OID", () => {
  const { link } = resolveLink(origin, relation);
  for (const [engine, expected] of [
    ["mysql", { database: "a.b", table: 'quote"items' }], ["postgres", { object: 4294967295 }],
    ["oracle", { object: 4294967295 }], ["sql_server", { object: 2147483647 }],
    ["snowflake", { schema: "a.b", table: 'quote"items' }],
  ]) {
    const next = targetSource({ ...link, source: { ...source, engine },
      relation: { ...relation, schema: "a.b", object: expected.object ?? null } });
    assert.equal(next.id, source.id);
    assert.equal(next.engine, engine);
    assert.deepEqual(sourceArgs(next), expected);
  }
});
