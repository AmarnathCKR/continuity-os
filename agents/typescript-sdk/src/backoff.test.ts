import assert from "node:assert/strict";
import { test } from "node:test";
import { backoffMs } from "./backoff.ts";

test("waits double up to a limit, and are random", () => {
  const longest = [0, 1, 2, 3, 20].map((retry) =>
    backoffMs(retry, 500, 3_000, 1),
  );
  assert.deepEqual(longest, [500, 1_000, 2_000, 3_000, 3_000]);
  assert.equal(backoffMs(2, 500, 3_000, 0), 0);
  assert.equal(backoffMs(1, 500, 3_000, 0.25), 250);
  const some = new Set(
    Array.from({ length: 20 }, () => backoffMs(0, 500, 3_000)),
  );
  assert.ok(some.size > 1);
});
