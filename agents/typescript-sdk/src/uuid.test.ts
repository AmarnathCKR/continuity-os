import assert from "node:assert/strict";
import { test } from "node:test";
import { uuidv7 } from "./uuid.ts";

test("IDs are version 7 UUIDs that hold their time and sort by it", () => {
  // The example of RFC 9562, appendix A.6.
  assert.match(
    uuidv7(0x017f22e279b0),
    /^017f22e2-79b0-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
  );
  assert.ok(uuidv7(1_000) < uuidv7(1_001));
  assert.equal(
    new Set(Array.from({ length: 10_000 }, () => uuidv7(1))).size,
    10_000,
  );
});
