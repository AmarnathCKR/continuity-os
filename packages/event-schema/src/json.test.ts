import assert from "node:assert/strict";
import { test } from "node:test";
import { JsonSyntaxError, parseJson } from "./json.ts";

const parse = (text: string) => parseJson(new TextEncoder().encode(text));

test("keeps number literals, member order and duplicate members", () => {
  const node = parse('{"b":1.0,"a":2E+3,"b":-0}');
  assert.equal(node.kind, "object");
  if (node.kind !== "object") return;
  assert.deepEqual(
    node.members.map(({ key, value }) => [
      key.value,
      value.kind === "number" ? value.text : "?",
    ]),
    [
      ["b", "1.0"],
      ["a", "2E+3"],
      ["b", "-0"],
    ],
  );
});

test("records byte spans, counting multi-byte characters", () => {
  const node = parse(' {"é":[true,null]} ');
  assert.equal(node.kind, "object");
  if (node.kind !== "object") return;
  assert.deepEqual([node.start, node.end], [1, 19]);
  const array = node.members[0]?.value;
  assert.deepEqual([array?.start, array?.end], [7, 18]);
});

test("decodes escapes and flags NUL and lone surrogates instead of failing", () => {
  const strings = (text: string) => {
    const node = parse(text);
    return node.kind === "string" ? node : assert.fail("not a string");
  };
  assert.equal(strings('"a\\n\\t\\/\\u00e9\\ud83d\\ude00"').value, "a\n\t/é😀");
  assert.equal(strings('"\\u0000"').hasNul, true);
  assert.equal(strings('"\\ud800"').hasLoneSurrogate, true);
  assert.equal(strings('"\\udc00"').hasLoneSurrogate, true);
  assert.equal(strings('"\\ud800\\n"').hasLoneSurrogate, true);
  assert.equal(strings('"\\ud800\\u0041"').value, "\ud800A");
  assert.equal(strings('"\\ud83d\\ude00"').hasLoneSurrogate, false);
});

test("refuses everything that is not JSON", () => {
  const invalid = [
    "",
    " ",
    "01",
    "1.",
    ".5",
    "+1",
    "-",
    "1e",
    "1e+",
    "tru",
    "nul",
    "[1,]",
    '{"a":1,}',
    "{,}",
    '{"a" 1}',
    '{"a":}',
    "{a:1}",
    "[1 2]",
    '"\\u12"',
    '"\\x"',
    '"unterminated',
    '"tab\there"',
    "'single'",
    "1 2",
    "[",
    "]",
    "NaN",
    "Infinity",
  ];
  for (const text of invalid) {
    assert.throws(() => parse(text), JsonSyntaxError, JSON.stringify(text));
  }
});

test("refuses invalid UTF-8 and a byte order mark", () => {
  const cases = [
    [0x22, 0xff, 0x22],
    [0x22, 0xc0, 0x80, 0x22], // overlong encoding of NUL
    [0x22, 0xed, 0xa0, 0x80, 0x22], // a surrogate encoded directly
    [0xef, 0xbb, 0xbf, 0x31],
  ];
  for (const bytes of cases) {
    assert.throws(
      () => parseJson(new Uint8Array(bytes)),
      JsonSyntaxError,
      String(bytes),
    );
  }
});

test("parses nesting far deeper than a call stack allows", () => {
  const depth = 200_000;
  const node = parse(`${"[".repeat(depth)}${"]".repeat(depth)}`);
  assert.equal(node.kind, "array");
});

test("parses a very long number literal without failing", () => {
  const node = parse("9".repeat(500_000));
  assert.equal(node.kind === "number" && node.text.length, 500_000);
});

test("checks the syntax of containers deeper than it keeps", () => {
  const deep = (inner: string) => `[[[${inner}]]]`;
  for (const inner of [
    "1 2",
    "[1 }2]",
    '{"a":1 x"b":2}',
    "[1,]",
    '{"a":1,}',
    '{"a" 1}',
    "{,}",
    "[",
    '"\\x"',
    "01",
  ]) {
    assert.throws(() => parse(deep(inner)), JsonSyntaxError, inner);
    assert.throws(
      () => parseJson(new TextEncoder().encode(deep(inner)), 2),
      JsonSyntaxError,
      inner,
    );
  }
  const kept = parseJson(
    new TextEncoder().encode(deep('{"a":[1,{"b":2}]}')),
    2,
  );
  assert.equal(kept.kind, "array");
  if (kept.kind !== "array") return;
  const second = kept.items[0];
  assert.equal(second?.kind, "array");
  if (second?.kind !== "array") return;
  assert.deepEqual(second.items[0], {
    kind: "array",
    start: 2,
    end: 21,
    items: [],
    truncated: true,
  });
});
