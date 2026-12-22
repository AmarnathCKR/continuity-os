// Runs the shared fixtures in ../fixtures. The Go validator runs the same files (task 05).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { type JsonNode, parseJson } from "./json.ts";
import {
  type CredentialScope,
  type Limits,
  validateRequest,
} from "./validate.ts";

const encoder = new TextEncoder();

function load(name: string): {
  bytes: Uint8Array;
  root: unknown;
  tree: JsonNode;
} {
  const bytes = readFileSync(new URL(`../fixtures/${name}`, import.meta.url));
  return {
    bytes,
    root: JSON.parse(bytes.toString("utf8")),
    tree: parseJson(bytes),
  };
}

interface Context {
  scope: CredentialScope;
  receivedAt: string;
  limits: Limits;
}

const events = load("events.json");
const requests = load("requests.json");
const context = (events.root as { context: Context }).context;

/** The exact bytes of each case's `event` value, as written in the fixture file. */
function eventBytes(caseIndex: number): Uint8Array {
  const root = events.tree;
  if (root.kind !== "object")
    throw new Error("events.json must hold an object");
  const cases = root.members.find(
    (member) => member.key.value === "cases",
  )?.value;
  if (cases?.kind !== "array") throw new Error("events.json must hold cases");
  const entry = cases.items[caseIndex];
  if (entry?.kind !== "object")
    throw new Error(`case ${caseIndex} is not an object`);
  const event = entry.members.find(
    (member) => member.key.value === "event",
  )?.value;
  if (event === undefined) throw new Error(`case ${caseIndex} has no event`);
  return events.bytes.subarray(event.start, event.end);
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const result = new Uint8Array(
    parts.reduce((total, part) => total + part.length, 0),
  );
  let offset = 0;
  for (const part of parts) {
    result.set(part, offset);
    offset += part.length;
  }
  return result;
}

interface EventCase {
  name: string;
  scope?: Partial<CredentialScope>;
  limits?: Partial<Limits>;
  raw?: string;
  event?: unknown;
  expect: Record<string, unknown>;
}

(events.root as { cases: EventCase[] }).cases.forEach((fixture, caseIndex) => {
  test(`event: ${fixture.name}`, () => {
    const event =
      fixture.raw === undefined
        ? eventBytes(caseIndex)
        : encoder.encode(fixture.raw);
    const body = concat(
      encoder.encode('{"events":['),
      event,
      encoder.encode("]}"),
    );
    const result = validateRequest(body, {
      scope: { ...context.scope, ...fixture.scope },
      receivedAt: new Date(context.receivedAt),
      limits: { ...context.limits, ...fixture.limits },
    });
    assert.ok(result.ok, "the request itself must be valid");
    const [actual] = result.events;
    assert.ok(actual);
    const { expect } = fixture;
    if (expect.status === "valid") {
      assert.equal(actual.status, "valid", JSON.stringify(actual));
      assert.deepEqual(
        {
          status: "valid",
          time: actual.event.time,
          clockSkew: actual.event.clockSkew,
          sequence: actual.event.sequence,
          serviceId: actual.event.serviceId,
        },
        expect,
      );
    } else {
      assert.equal(actual.status, "rejected", JSON.stringify(actual));
      const compared: Record<string, unknown> = {
        status: actual.status,
        code: actual.code,
        path: actual.path,
      };
      if ("eventId" in expect) compared.eventId = actual.eventId ?? null;
      assert.deepEqual(compared, expect);
    }
  });
});

interface RequestCase {
  name: string;
  limits?: Partial<Limits>;
  body?: string;
  bodyBase64?: string;
  expect: {
    status?: number;
    code?: string;
    events?: Record<string, unknown>[];
  };
}

for (const fixture of (requests.root as { cases: RequestCase[] }).cases) {
  test(`request: ${fixture.name}`, () => {
    const body =
      fixture.bodyBase64 === undefined
        ? encoder.encode(fixture.body ?? "")
        : new Uint8Array(Buffer.from(fixture.bodyBase64, "base64"));
    const result = validateRequest(body, {
      scope: context.scope,
      receivedAt: new Date(context.receivedAt),
      limits: { ...context.limits, ...fixture.limits },
    });
    const { expect } = fixture;
    if (expect.events === undefined) {
      assert.equal(result.ok, false, JSON.stringify(result));
      if (result.ok) return;
      assert.deepEqual({ status: result.status, code: result.code }, expect);
      return;
    }
    assert.ok(result.ok, JSON.stringify(result));
    assert.equal(result.events.length, expect.events.length);
    expect.events.forEach((expected, index) => {
      const actual = result.events[index] as unknown as Record<string, unknown>;
      // Only the keys the fixture states are compared.
      const compared = Object.fromEntries(
        Object.keys(expected).map((key) => [key, actual[key] ?? null]),
      );
      assert.deepEqual(compared, expected, `event ${index}`);
    });
  });
}
