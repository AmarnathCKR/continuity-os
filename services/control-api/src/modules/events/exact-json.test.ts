import assert from "node:assert/strict";
import { test } from "node:test";
import { parseExactJson } from "./exact-json.ts";

test("every number keeps its text", () => {
  for (const text of [
    '{"a":12345678901234567890}',
    '{"a":[1.10,-0,0.00000000000000000001,100000000000000000000]}',
    '{"a":{"b":0.12345678901234567890123456789}}',
    '{"a":1,"b":-2.5,"c":true,"d":null,"e":"1.10"}',
    '{"__proto__":{"admin":true},"constructor":1}',
  ])
    assert.equal(JSON.stringify(parseExactJson(text)), text);
});

test("ordinary numbers stay numbers, and no key reaches the prototype", () => {
  const value = parseExactJson('{"a":1.5,"__proto__":{"admin":true}}') as {
    a: unknown;
    admin?: unknown;
  };
  assert.equal(value.a, 1.5);
  assert.equal(value.admin, undefined);
});
