import assert from "node:assert/strict";
import { test } from "node:test";
import { validateRequest } from "./validate.ts";

const scope = {
  tenantId: "0194f1a2-0000-7000-8000-0000000000a1",
  projectId: "0194f1a2-0000-7000-8000-0000000000a2",
  systemId: "0194f1a2-0000-7000-8000-0000000000a3",
  environmentId: "0194f1a2-0000-7000-8000-0000000000a4",
  serviceId: null,
  linkedServiceIds: [],
};
const body = new TextEncoder().encode('{"events":[{}]}');
const receivedAt = new Date("2026-12-21T12:00:00Z");

test("limits that are not positive integers are configuration errors, not silent passes", () => {
  for (const value of [Number.NaN, 0, -1, 1.5, Number.POSITIVE_INFINITY]) {
    assert.throws(
      () =>
        validateRequest(body, {
          scope,
          receivedAt,
          limits: { maxEventBytes: value },
        }),
      TypeError,
      String(value),
    );
  }
});

test("an invalid receipt time is a configuration error", () => {
  assert.throws(
    () => validateRequest(body, { scope, receivedAt: new Date("not a date") }),
    TypeError,
  );
});
