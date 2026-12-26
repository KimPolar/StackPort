import { strict as assert } from "node:assert";
import { registerHooks } from "node:module";
import { test } from "node:test";

const hooks = registerHooks({ resolve(specifier, context, next) {
  return next(specifier === "./editorSyntax" && context.parentURL?.endsWith("/src/sqlHistoryPreview.ts") ? "./editorSyntax.ts" : specifier, context);
} });
const { maskHistorySql } = await import("../src/sqlHistoryPreview.ts");
hooks.deregister();

test("dialect quoting and comments hide keywords even when they could be valid SQL", () => {
  for (const [language, source] of [
    ["sqlite", "'DROP ''TABLE''', [DELETE], \"UPDATE\", " + "\x60INSERT\x60" + ", $한글::name(SELECT) -- ALTER\n"],
    ["mysql", "'DROP ''TABLE''', \"DELETE\", \x60UPDATE\x60 # ALTER\n"],
    ["postgres", "$태그$'DROP TABLE'$태그$, E'quote\\'DELETE', U&\"UPDATE\" /* text /* INSERT */ ALTER */"],
    ["oracle", "q'{DROP 'TABLE'}', NQ'!DELETE!', :UPDATE, \"INSERT\" /* ALTER */"],
    ["tsql", "N'DROP ''TABLE''', [abc]] DELETE], @UPDATE, #INSERT /* nested /* ALTER */ UPDATE */"],
    ["snowflake", "$$DROP 'TABLE'$$, 'quote\\'DELETE', :UPDATE, \"INSERT\" /* text /* UPDATE */ ALTER */"],
  ]) {
    const preview = maskHistorySql("SELECT " + source + " FROM private_name", language);
    assert.match(preview, /^SELECT .*FROM …$/, language);
    assert.doesNotMatch(preview, /DROP|TABLE|DELETE|UPDATE|INSERT|ALTER|private_name/, language);
  }
});

test("escaped string cut at a trailing backslash or the input limit stays masked", () => {
  for (const [language, prefix] of [
    ["mysql", "'"], ["mysql", '"'], ["snowflake", "'"], ["postgres", "E'"],
  ]) {
    const start = "SELECT " + prefix + "literal \\" + prefix.at(-1) + "DROP TABLE ";
    assert.equal(maskHistorySql(start + "\\", language), "SELECT …");
    assert.equal(maskHistorySql(start.padEnd(4095, "a") + "\\x" + prefix.at(-1) + " FROM secret", language), "SELECT …");
  }
});

test("ambiguous escape modes and overlapping quoted or commented regions hide the remaining text", () => {
  for (const [language, source] of [
    ["mysql", "'slash\\', 'DROP TABLE'"], ["mysql", '"slash\\", "DROP TABLE"'],
    ["postgres", "'slash\\' DROP TABLE'"], ["postgres", "123$$ DROP TABLE $$"],
    ["snowflake", ":x$$ DROP TABLE $$"],
    ["sqlite", "$key(/* DROP TABLE */)"], ["sqlite", ":name('DROP TABLE')"],
    ["sqlite", "@arg(-- DROP TABLE)"], ["sqlite", "[a]]DROP TABLE]"],
    ["sqlite", "/* a /* b */ DROP TABLE */"],
  ]) {
    assert.equal(maskHistorySql("SELECT " + source, language), "SELECT …", language + " " + source);
  }
});

test("literals and qualified identifiers are hidden, even when spelled like keywords", () => {
  for (const lang of ["sqlite", "postgres", "mysql", "tsql", "oracle", "snowflake"]) {
    const preview = maskHistorySql("SELECT TRUE, FALSE, NULL, name.DROP, name.TABLE, ſelect FROM data", lang);
    assert.doesNotMatch(preview, /TRUE|FALSE|NULL|DROP|TABLE|name|data/);
    assert.equal(preview.match(/SELECT/g)?.length, 1);
    assert.ok(maskHistorySql("SELECT 1 FROM data; ".repeat(1024), lang).length <= 162);
    assert.doesNotMatch(maskHistorySql(" ".repeat(4092) + "DROP_secret", lang), /DROP/);
  }
});
