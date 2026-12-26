import assert from "node:assert/strict";
import { test } from "node:test";
import { formatCellJson } from "../src/cellJson.ts";

test("JSON cell formatting preserves duplicate and numeric object keys, exact numeric spelling and escapes", () => {
  const source = ' \n {"9" : -0, "1":[ 9223372036854775807, 1.2300e-05, -9007199254740993, 1E+999 ],\r\n' +
    '"9":"a \\t \\" \\\\ \\/ \\u00FF 가나다 🚀", "tags": { "x": true, "y" : [null,false], "z":[ {}, [] ] }} \t';
  const pretty = [
    '{',
    '  "9": -0,',
    '  "1": [',
    '    9223372036854775807,',
    '    1.2300e-05,',
    '    -9007199254740993,',
    '    1E+999',
    '  ],',
    '  "9": "a \\t \\" \\\\ \\/ \\u00FF 가나다 🚀",',
    '  "tags": {',
    '    "x": true,',
    '    "y": [',
    '      null,',
    '      false',
    '    ],',
    '    "z": [',
    '      {},',
    '      []',
    '    ]',
    '  }',
    '}',
  ].join("\n");
  const compact = '{"9":-0,"1":[9223372036854775807,1.2300e-05,-9007199254740993,1E+999],' +
    '"9":"a \\t \\" \\\\ \\/ \\u00FF 가나다 🚀","tags":{"x":true,"y":[null,false],"z":[{},[]]}}';
  for (const input of [source, pretty, compact]) {
    assert.equal(formatCellJson(input, "check", 8192), input);
    assert.equal(formatCellJson(input, "pretty", 8192), pretty);
    assert.equal(formatCellJson(input, "compact", 8192), compact);
  }
});

test("JSON scalar values and empty containers keep all significant string content", () => {
  for (const input of ['""', '"  [x] , : {}  "', '"\\uD83D\\uDe80"', '"\\b\\f\\t\\r\\n"', '"\\u0000"', "null",
    "true", "false", "-0.0", "0e0", "1e-2", "{}", "[]", '"__proto__"', '"\u2028\u2029"']) {
    assert.equal(formatCellJson(" \t" + input + "\r\n", "pretty", 512), input);
    assert.equal(formatCellJson("\r\n" + input, "compact", 512), input);
  }
});

test("all modes reject non-JSON values, partial numbers, extra separators, invalid escapes and missing delimiters", () => {
  for (const input of ["", "  ", "\uFEFF{}", "\u00a0null", "Infinity", "NaN", "+1", ".1", "-.1", "01", "1.", "2e", "2e+",
    "0x123", "true false", "{a:1}", '{"x" 1}', '{"x": }', '{"x":1,}', '{"x":1 "y":2}', "{]", "[}", "]", "[,1]",
    "[1,]", "[true,,false]", "[]{}", "/*x*/null", "false //x", "'x'", '"x\t"', '"\0"', '"\n"', '"\\v"', '"\\',
    '"\\u"', '"\\u0ag0"', '"\\u012', '"unfinished']) {
    assert.throws(() => JSON.parse(input));
    for (const mode of ["pretty", "compact", "check"]) {
      assert.throws(() => formatCellJson(input, mode, 2048), /JSON \d+행 \d+열/);
    }
  }
});

test("errors use one-based line and Unicode column numbers without disclosing cell text", () => {
  for (const newline of ["\r\n", "\r", "\n"]) {
    const input = '{"secret":"private",' + newline + ' "🚀": ]';
    assert.throws(() => formatCellJson(input, "check", 512), error =>
      /JSON 2행 7열/.test(error.message) && !/secret|private/.test(error.message));
  }
  assert.throws(() => formatCellJson('"\uD800"', "compact", 32), /1행 2열.*UTF-8/);
});

test("UTF-8 budgets cover input and formatted output and reject excess nesting before stack exhaustion", () => {
  const value = '["한🚀"]';
  const output = '[\n  "한🚀"\n]';
  assert.equal(formatCellJson(value, "check", 11), value);
  assert.equal(formatCellJson(value, "pretty", 15), output);
  assert.throws(() => formatCellJson(value, "compact", 10), /10바이트/);
  assert.throws(() => formatCellJson(value, "pretty", 14), /14바이트/);
  for (const limit of [0, NaN, Infinity, -1, 1.25]) assert.throws(() => formatCellJson("0", "check", limit), /크기/);
  assert.throws(() => formatCellJson(" ".repeat(1024 * 1024) + "1", "compact", 2 ** 32), /크기/);
  const nested = depth => "[".repeat(depth) + "0" + "]".repeat(depth);
  assert.equal(formatCellJson(nested(64), "compact", 1024), nested(64));
  assert.throws(() => formatCellJson(nested(65), "pretty", 1024 * 1024), /중첩/);
  assert.throws(() => formatCellJson(nested(100000), "check", 1024 * 1024), /중첩/);
});
