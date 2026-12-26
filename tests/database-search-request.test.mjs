import assert from "node:assert/strict";
import { test, afterEach } from "node:test";
import { createSearchRequest } from "../src/databaseSearchRequest.ts";

function mock(handler) {
  const calls = [];
  globalThis.window = { __TAURI_INTERNALS__: { async invoke(command, args) {
    calls.push([command, args]);
    return handler(command, args);
  } } };
  return calls;
}
afterEach(() => { delete globalThis.window; });

test("stopping before the SQLite token arrives consumes only a confirmed cancelled token", async () => {
  const token = Promise.withResolvers();
  const calls = mock(command => {
    if (command === "prepare_query") return token.promise;
    if (command === "cancel_query") return true;
    throw new Error("cancelled before executing");
  });
  const task = createSearchRequest("sqlite", "p");
  const pending = task.run("sqlite_foreign_key_page", { table: "t" });
  task.cancel();
  task.cancel();
  token.resolve("q");
  assert.equal(await pending, null);
  assert.deepEqual(calls.slice(1), [
    ["cancel_query", { token: "q" }],
    ["sqlite_foreign_key_page", { id: "p", request: "q", table: "t" }],
  ]);
  await assert.rejects(task.run("search_sqlite_values", {}), /이미 사용/);
});

test("no SQLite page read after an unconfirmed stop during preparation", async () => {
  const calls = mock(command => command === "prepare_query" ? "token" : false);
  const task = createSearchRequest("sqlite", "p");
  const pending = task.run("sqlite_foreign_key_page", {});
  task.cancel();
  await assert.rejects(pending, /중단 여부/);
  assert.deepEqual(calls.map(([name]) => name), ["prepare_query", "cancel_query", "cancel_query", "cancel_query"]);
});

test("one UUID survives registration retries and late PostgreSQL results are discarded", async () => {
  const read = Promise.withResolvers();
  let attempts = 0;
  const calls = mock(command => {
    if (command === "postgres_foreign_key_page") return read.promise;
    if (++attempts === 1) return false;
    read.resolve({ rows: ["late"] });
    return true;
  });
  const task = createSearchRequest("postgres", "pg");
  const pending = task.run("postgres_foreign_key_page", { object: 22 });
  task.cancel();
  assert.equal(await pending, null);
  const { request } = calls[0][1];
  assert.match(request, /^[0-9a-f-]{36}$/);
  assert.deepEqual(calls.slice(1), Array(2).fill(["cancel_postgres_sql", { id: "pg", request }]));
});

test("an unconfirmed MySQL stop drops the late result but does not claim cancellation", async () => {
  const read = Promise.withResolvers();
  const calls = mock(command => command === "mysql_foreign_key_page" ? read.promise : false);
  const task = createSearchRequest("mysql", "my");
  const pending = task.run("mysql_foreign_key_page", {});
  task.cancel();
  read.resolve({ rows: ["late"] });
  await assert.rejects(pending, /중단 여부/);
  assert.deepEqual(calls[1], ["cancel_mysql_sql", { id: "my", requestId: calls[0][1].request }]);
});

test("a settled request cannot stop subsequent searches and read errors reach the caller", async () => {
  const calls = mock((_, { input }) => {
    if (input === "bad") throw new Error("denied");
    return input;
  });
  const task = createSearchRequest("oracle", "db");
  assert.equal(await task.run("search_oracle_values", { input: "ok" }), "ok");
  task.cancel();
  await assert.rejects(createSearchRequest("oracle", "db").run("search_oracle_values", { input: "bad" }), /denied/);
  assert.equal(calls.length, 2);
  assert.notEqual(calls[0][1].request, calls[1][1].request);
});
