import { strict as assert } from "node:assert";
import { registerHooks } from "node:module";
import { test } from "node:test";

const hooks = registerHooks({ resolve(specifier, context, next) {
  return next(["./sqlHistory", "./sqlHistoryPreview", "./sqlHistorySecrets", "./editorSyntax"].includes(specifier) &&
    context.parentURL?.includes("/src/sqlHistory") ? specifier + ".ts" : specifier, context);
} });
const { addSqlHistoryEntry, createSqlHistoryEntry, filterSqlHistory, maskHistorySql, sqlHistorySource, sumHistoryCounts } = await import("../src/sqlHistory.ts");
const { SqlHistorySession } = await import("../src/sqlHistorySession.ts");
hooks.deregister();

function entry(id, profile, sql = "SELECT 1", scope = "document") {
  return createSqlHistoryEntry(id, profile, scope, sql, 100, { status: "completed", displayedRows: 1, elapsedMs: 5 }, "sqlite", true);
}

test("masked SQLite history hides literals, parameter names, identifiers, and comments", () => {
  const sql = "select 'literal😀 ; ''inside''', \"quoted-column\", 1234, x'BEEF', :internalName, `privateName` from privateTable /* sensitive note */;";
  const masked = maskHistorySql(sql);
  assert.equal(masked, "SELECT … , … , … , … , … , … FROM … ;");
  assert.equal(maskHistorySql("SELECT 'unterminated secret"), "SELECT …");
  assert.equal(maskHistorySql("-- just a note ; 'hidden'"), "…");
  assert.equal(maskHistorySql("SELECT " + "a".repeat(7000)), "SELECT … …");
  assert.ok(maskHistorySql("SELECT " + "a, ".repeat(1000)).length <= 162);
  const record = entry(1, "a", sql, "selection");
  assert.equal(record.sql, sql);
  assert.equal(record.masked, masked);
  assert.equal(record.scope, "selection");
});

test("orders late completions and bounds history per connection", () => {
  let history = [];
  for (let id = 1; id <= 35; id++) history = addSqlHistoryEntry(history, entry(id, "a"));
  history = addSqlHistoryEntry(history, entry(36, "b"));
  history = addSqlHistoryEntry(history, entry(0, "a"));
  assert.equal(history.length, 31);
  assert.deepEqual(history.map(item => item.id), Array.from({ length: 31 }, (_, index) => 36 - index));
  assert.equal(history.filter(item => item.profileId === "b").length, 1);
});

test("masks network SQL using each dialect and supports retaining preview metadata only", () => {
  for (const [dialect, sql, hidden] of [
    ["postgres", "SELECT $private$literal-private$private$, E'escape\\'private' FROM account_private", /private|literal|escape/iu],
    ["mysql", "SELECT 'escape\\'private', `account_private` FROM db_private", /private|escape/iu],
    ["tsql", "SELECT N'literal-private', [account_private] FROM db_private", /private|literal/iu],
    ["oracle", "SELECT nq'[literal-private]', \"account_private\" FROM db_private", /private|literal/iu],
    ["snowflake", "SELECT $$literal-private;$$, \"account_private\" FROM db_private", /private|literal/iu],
  ]) {
    const result = createSqlHistoryEntry(1, "connection", "statement", sql, 5,
      { status: "completed", affectedRows: 2 }, dialect, false);
    assert.equal(result.sql, null);
    assert.equal(result.withheld, "masked_only");
    assert.doesNotMatch(result.masked, hidden);
    assert.match(result.masked, dialect === "mysql" ? /^SELECT …$/u : /^SELECT.*FROM/u);
    assert.equal(result.outcome.affectedRows, 2);
    assert.ok(maskHistorySql("SELECT 'word' FROM hidden; ".repeat(100), dialect).length <= 162);
  }
});

test("takes the executed UTF-8 scope and leaves unavailable counts unset", () => {
  const omitted = "SELECT '처음😀';\n";
  const executed = "SELECT '둘째';";
  const start = Buffer.byteLength(omitted);
  const end = start + Buffer.byteLength(executed);
  assert.equal(sqlHistorySource(omitted + executed, { start, end }), executed);
  assert.equal(sqlHistorySource(omitted + executed, { start: start - 4, end: start - 1 }), undefined);
  assert.equal(sqlHistorySource(omitted + executed), undefined);
  assert.equal(sumHistoryCounts([null, undefined]), undefined);
  assert.equal(sumHistoryCounts([null, 0]), 0);
  assert.equal(sumHistoryCounts([10, null, 2]), 12);
  assert.equal(sumHistoryCounts([Number.MAX_SAFE_INTEGER, 1]), undefined);
});

test("bounds total entries and retained SQL independently of profile counts", () => {
  let history = [];
  for (let id = 1; id <= 130; id++) history = addSqlHistoryEntry(history, entry(id, String(id)));
  assert.equal(history.length, 120);
  const large = "s".repeat(64 * 1024);
  for (let id = 131; id <= 160; id++) history = addSqlHistoryEntry(history, entry(id, "a", large));
  assert.equal(history.length, 16);
  const oversized = entry(161, "a", large + "more");
  assert.equal(oversized.sql, null);
  assert.equal(addSqlHistoryEntry(history, oversized)[0], oversized);
});

test("default previews, opt-in credentials and search never expose an unmasked fragment", () => {
  const session = new SqlHistorySession();
  const sql = "SELECT 'hidden-value' FROM hidden_table";
  const run = () => session.start("dev", "sqlite", "selection", sql)({ status: "completed" });
  run();
  assert.doesNotMatch(JSON.stringify(session.snapshot()), /hidden/);
  session.configure("dev", { mode: "source", minutes: 0 });
  run();
  session.start("dev", "postgres", "document", "SELECT 1 /* password=do-not-save */")({ status: "error" });
  const { entries } = session.snapshot();
  assert.equal(entries[0].withheld, "secret");
  assert.equal(entries[0].sql, null);
  assert.equal(entries[1].sql, sql);
  assert.equal(entries[2].sql, null);
  assert.doesNotMatch(JSON.stringify(entries), /do-not-save/);
  assert.deepEqual(filterSqlHistory(entries, "hidden", ""), []);
  assert.deepEqual(filterSqlHistory(entries, "선택 select 완료", "completed"), entries.slice(1));
  assert.deepEqual(filterSqlHistory(entries, "select", "error"), []);
  session.remove("prod", entries[1].id);
  assert.equal(session.snapshot().entries.length, 3);
  session.remove("dev", entries[1].id);
  assert.deepEqual(session.snapshot().entries, [entries[0], entries[2]]);
});

test("late replies cannot revive cleared, suspended or discarded SQL on a connection", () => {
  const session = new SqlHistorySession();
  const mode = mode => session.configure("a", { mode, minutes: 0 });
  const begin = (profile = "a") => session.start(profile, "postgres", "statement", "SELECT 'original'");
  const complete = { status: "completed" };
  const before = begin();
  mode("source");
  before(complete, "SELECT 'resolved'");
  const pending = begin();
  const other = begin("b");
  begin()(complete);
  mode("masked");
  mode("source");
  pending(complete, "SELECT 'resolved'");
  pending(complete);
  assert.equal(session.snapshot().entries.length, 3);
  assert.doesNotMatch(JSON.stringify(session.snapshot()), /original|resolved/);
  const old = begin();
  mode("off");
  const skipped = begin();
  mode("source");
  old(complete);
  skipped(complete);
  assert.equal(session.snapshot().entries.length, 3);
  const cleared = begin();
  session.clear(new Set(["a"]), true);
  other(complete);
  cleared(complete);
  assert.equal(session.policy("a").mode, "masked");
  assert.deepEqual(session.snapshot().entries.map(e => e.profileId), ["b"]);
  const cancelled = begin();
  cancelled(null);
  cancelled(complete);
  assert.equal(session.snapshot().entries.length, 1);
});

test("retention uses submission time, including pending queries and changes to the interval", t => {
  t.mock.timers.enable({ apis: ["Date"], now: 100 });
  const session = new SqlHistorySession();
  const begin = () => session.start("test", "sqlite", "document", "SELECT 1");
  const complete = { status: "completed" };
  session.configure("test", { mode: "source", minutes: 15 });
  begin()(complete);
  const pending = begin();
  assert.equal(session.snapshot().nextExpiry, 900100);
  t.mock.timers.tick(900000);
  session.configure("test", { mode: "source", minutes: 60 });
  pending(complete);
  assert.equal(session.snapshot().entries.length, 0);
  begin()(complete);
  t.mock.timers.tick(1200000);
  session.configure("test", { mode: "masked", minutes: 15 });
  assert.equal(session.snapshot().entries.length, 0);
  assert.equal(session.snapshot().nextExpiry, Infinity);
});
