import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";

// Resolve the same shared module as Vite for both entry points.
const hooks = registerHooks({ resolve(specifier, context, next) {
  return next(specifier === "./gridSearchCore" ? specifier + ".ts" : specifier, context);
} });
const { searchGrid, runGridSearch } = await import("../src/gridSearch.ts");
let receive;
globalThis.self = { addEventListener(type, handler) { if (type === "message") receive = handler; } };
await import("../src/gridSearch.worker.ts");
delete globalThis.self;
hooks.deregister();

const options = (query, overrides = {}) => ({ query, regex: false, whole: false, caseSensitive: false, ...overrides });
const hit = (row, column) => ({ row, column });

test("literal search visits each matching cell once in page order, skipping missing values", () => {
  const rows = [[null, "NULL", "nulL(Null)", ""], [], ["Null", "NU", "LL"]];
  assert.deepEqual(searchGrid(rows, options("")), { hits: [] });
  assert.deepEqual(searchGrid(rows, options("null")).hits, [hit(0, 1), hit(0, 2), hit(2, 0)]);
  assert.deepEqual(searchGrid(rows, options("NULL", { caseSensitive: true })).hits, [hit(0, 1)]);
  assert.deepEqual(searchGrid(rows, options("null", { whole: true })).hits, [hit(0, 1), hit(2, 0)]);
  assert.deepEqual(searchGrid([[null, "", " "]], options(" ", { whole: true })).hits, [hit(0, 2)]);
});

test("literals escape all syntax, retain Unicode case folding and preserve newlines", () => {
  const literal = ".*+?^$\\{}()|[]/\n𐐀한글😀";
  const rows = [[literal, "x" + literal, literal.toLowerCase(), ""]];
  assert.deepEqual(searchGrid(rows, options(literal, { whole: true })).hits, [hit(0, 0), hit(0, 2)]);
  assert.deepEqual(searchGrid(rows, options(literal, { caseSensitive: true })).hits, [hit(0, 0), hit(0, 1)]);
  assert.deepEqual(searchGrid([["ΟΣ", "ος", "οσ"]], options("σ")).hits, [hit(0, 0), hit(0, 1), hit(0, 2)]);
});

test("whole-cell expressions group alternatives, preserve captures and support zero-width and Unicode matches", () => {
  const pattern = query => options(query, { regex: true, whole: true });
  const rows = [["a", "ab", "xa", "ab!", "a\n", "AB"], [null, "", "글자", "💡"]];
  assert.deepEqual(searchGrid(rows, pattern("a|ab")).hits, [hit(0, 0), hit(0, 1), hit(0, 5)]);
  assert.deepEqual(searchGrid(rows, pattern("^$")).hits, [hit(1, 1)]);
  assert.deepEqual(searchGrid(rows, pattern("\\p{Script=Hangul}+|\\p{Emoji_Presentation}")).hits, [hit(1, 2), hit(1, 3)]);
  assert.deepEqual(searchGrid([["가가", "가나"]], pattern("(.)\\1")).hits, [hit(0, 0)]);
  assert.deepEqual(searchGrid(rows, options("(?=b)", { regex: true, caseSensitive: true })).hits, [hit(0, 1), hit(0, 3)]);
});

test("invalid expressions and malformed data never expose input or retain partial hits", () => {
  for (const query of ["PRIVATE[", "PRIVATE)|(?:x"]) {
    const result = searchGrid([["PRIVATE_CELL"]], options(query, { regex: true, whole: true }));
    assert.match(result.error, /정규식/);
    assert.doesNotMatch(result.error, /PRIVATE/);
    assert.deepEqual(result.hits, []);
  }
  const result = searchGrid([["a", undefined]], options("a"));
  assert.deepEqual(result.hits, []);
  assert.match(result.error, /입력|확인/);
});

test("UTF-16, row and cell limits reject the entire page before creating a worker", async t => {
  const workers = fixture(t);
  const query = "📁".repeat(256);
  const text = "a".repeat(8 * 1024 * 1024);
  assert.deepEqual(searchGrid([[query]], options(query)).hits, [hit(0, 0)]);
  assert.deepEqual(searchGrid([[text]], options("a")).hits, [hit(0, 0)]);
  for (const [rows, term, error] of [
    [[["a"]], query + "a", /512/],
    [[["a", text]], "a", /8,388,608/],
    [[["a"], ...Array(1000).fill([])], "a", /1,000/],
    [[["a"], Array(65536).fill(null)], "a", /65,536/],
  ]) {
    const expected = searchGrid(rows, options(term));
    assert.match(expected.error, error);
    assert.deepEqual(expected.hits, []);
    assert.deepEqual(await runGridSearch(rows, options(term, { regex: true }), new AbortController().signal), expected);
  }
  assert.equal(workers.length, 0);
});

// Run the actual worker handler with a controllable browser task queue.
function fixture(t) {
  const workers = [];
  t.mock.timers.enable({ apis: ["setTimeout"] });
  globalThis.Worker = class {
    terminated = 0;
    constructor(url, options) {
      assert.match(url.pathname, /\/gridSearch\.worker\.ts$/);
      assert.equal(options.type, "module");
      workers.push(this);
    }
    postMessage(request) { this.request = request; }
    respond() {
      globalThis.self = { postMessage: data => this.onmessage({ data }) };
      try { receive({ data: this.request }); } finally { delete globalThis.self; }
    }
    terminate() { this.terminated++; }
  };
  t.after(() => { delete globalThis.Worker; });
  return workers;
}

test("only expression mode schedules a worker and successful replies terminate it", async t => {
  const workers = fixture(t);
  const signal = new AbortController().signal;
  assert.deepEqual(await runGridSearch([["a"]], options("a"), signal), { hits: [hit(0, 0)] });
  assert.deepEqual(await runGridSearch([["a"]], options("", { regex: true }), signal), { hits: [] });
  assert.equal(workers.length, 0);
  const request = runGridSearch([["x", "확인 123"]], options("\\d+", { regex: true }), signal);
  workers[0].respond();
  assert.deepEqual(await request, { hits: [hit(0, 1)] });
  t.mock.timers.tick(2000);
  assert.equal(workers[0].terminated, 1);
});

test("abort and deadline terminate only their own workers, including late replies", async t => {
  const workers = fixture(t);
  const first = new AbortController(), second = new AbortController();
  const search = owner => runGridSearch([["a"]], options("a", { regex: true }), owner.signal);
  const a = search(first), b = search(second);
  first.abort();
  assert.deepEqual(await a, { hits: [] });
  assert.deepEqual(await search(first), { hits: [] });
  workers[0].respond();
  t.mock.timers.tick(1499);
  assert.equal(workers[1].terminated, 0);
  t.mock.timers.tick(1);
  const result = await b;
  assert.match(result.error, /1\.5초/);
  assert.deepEqual(result.hits, []);
  second.abort();
  workers[1].respond();
  assert.deepEqual(workers.map(worker => worker.terminated), [1, 1]);
});

test("worker startup, message and cloning failures return safe errors without synchronous regex fallback", async t => {
  const workers = fixture(t);
  const search = () => runGridSearch([["PRIVATE_CELL"]], options("PRIVATE", { regex: true }), new AbortController().signal);
  const failed = search();
  workers[0].onerror({ message: "PRIVATE", preventDefault() {} });
  const broken = search();
  workers[1].onmessageerror();
  globalThis.Worker.prototype.postMessage = () => { throw new Error("PRIVATE"); };
  const clone = search();
  delete globalThis.Worker;
  for (const result of await Promise.all([failed, broken, clone, search()])) {
    assert.deepEqual(result.hits, []);
    assert.match(result.error, /정규식/);
    assert.doesNotMatch(result.error, /PRIVATE/);
  }
  assert.deepEqual(workers.map(worker => worker.terminated), [1, 1, 1]);
});
