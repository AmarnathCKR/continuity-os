import assert from "node:assert/strict";
import { test } from "node:test";
import { fingerprint } from "./idempotency.ts";

test("a fingerprint ignores field order but nothing else", () => {
  const base = fingerprint("op", { a: 1, nested: { x: [1, { y: 2, z: 3 }] } });
  assert.equal(
    fingerprint("op", { nested: { x: [1, { z: 3, y: 2 }] }, a: 1 }),
    base,
  );
  for (const [operation, input] of [
    ["other", { a: 1, nested: { x: [1, { y: 2, z: 3 }] } }],
    ["op", { a: 2, nested: { x: [1, { y: 2, z: 3 }] } }],
    ["op", { a: 1, nested: { x: [{ y: 2, z: 3 }, 1] } }],
    ["op", { a: "1", nested: { x: [1, { y: 2, z: 3 }] } }],
    ["op", { a: 1 }],
  ] as const) {
    assert.notEqual(fingerprint(operation, input), base);
  }
});
