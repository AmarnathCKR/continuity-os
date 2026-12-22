import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { type CredentialScope, validateRequest } from "./validate.ts";

const read = (name: string): unknown =>
  JSON.parse(
    readFileSync(new URL(`../fixtures/${name}`, import.meta.url), "utf8"),
  );

const { context } = read("events.json") as {
  context: { scope: CredentialScope; receivedAt: string };
};
const { cases } = read("content-hash.json") as {
  cases: {
    name: string;
    serviceId?: string;
    raw: string;
    canonical: string;
    sha256: string;
  }[];
};

for (const vector of cases) {
  test(`content hash: ${vector.name}`, () => {
    const result = validateRequest(
      new TextEncoder().encode(`{"events":[${vector.raw}]}`),
      {
        scope: { ...context.scope, serviceId: vector.serviceId ?? null },
        receivedAt: new Date(context.receivedAt),
      },
    );
    assert.ok(result.ok);
    const [event] = result.events;
    assert.equal(event?.status, "valid", JSON.stringify(event));
    if (event?.status !== "valid") return;
    assert.equal(event.event.canonical, vector.canonical);
    assert.equal(event.event.contentHash, vector.sha256);
    // The vector's hash is the plain SHA-256 of its hand-written canonical text.
    assert.equal(
      createHash("sha256").update(vector.canonical).digest("hex"),
      vector.sha256,
    );
  });
}

test("the same event with 1.0 instead of 1 has a different hash", () => {
  const hash = (value: string) => {
    const result = validateRequest(
      new TextEncoder().encode(
        `{"events":[{"specversion":"1.0","id":"e1","source":"/s","type":"t.created","time":"2026-12-21T11:59:30Z","correlationid":"c1","data":{"n":${value}}}]}`,
      ),
      { scope: context.scope, receivedAt: new Date(context.receivedAt) },
    );
    const event = result.ok ? result.events[0] : undefined;
    return event?.status === "valid" ? event.event.contentHash : undefined;
  };
  assert.ok(hash("1"));
  assert.notEqual(hash("1"), hash("1.0"));
});
