// Keeps the published JSON Schemas consistent with the validator. Every valid fixture must satisfy the
// event schema, and every rejected fixture whose rule JSON Schema can express must fail it.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { Ajv2020 } from "ajv/dist/2020.js";

const read = (path: string): unknown =>
  JSON.parse(readFileSync(new URL(`../${path}`, import.meta.url), "utf8"));

// strictRequired would refuse `required` inside the oneOf that allows exactly one of data and payload,
// because those properties are declared on the parent schema. That is standard JSON Schema.
const ajv = new Ajv2020({
  strict: true,
  strictRequired: false,
  allErrors: true,
});
const eventSchema = ajv.compile(read("schemas/event.v1.json") as object);
const requestSchema = ajv.compile(
  read("schemas/ingest-request.v1.json") as object,
);
const responseSchema = ajv.compile(
  read("schemas/ingest-response.v1.json") as object,
);

/** Rules that only the validators check (event.v1.json says so in its description). */
const SCHEMA_CANNOT_EXPRESS: Readonly<Record<string, string>> = {
  "February 29 in a common year": "real calendar dates",
  "February 30": "real calendar dates",
  "eleven extensions": "the number of extensions",
  "negative zero sequence": "number literal text",
  "sequence with a fraction": "number literal text",
  "sequence with an exponent": "number literal text",
  "source with a bad percent escape": "URI-reference structure",
  "source with an invalid scheme": "URI-reference structure",
  "source with brackets outside an authority": "URI-reference structure",
  "source with two fragments": "URI-reference structure",
  "source with a non-numeric port": "URI-reference structure",
  "source with two colons in the authority": "URI-reference structure",
  "source with two @ in the authority": "URI-reference structure",
  "year zero": "the year range after conversion to UTC",
  "year one that is year zero in UTC": "the year range after conversion to UTC",
};

/** Codes that depend on the JSON text, the credential, the clock or other events. */
const NOT_SCHEMA_CODES = new Set([
  "INVALID_JSON",
  "EVENT_TOO_LARGE",
  "EVENT_TIME_IN_FUTURE",
  "SCOPE_MISMATCH",
  "UNKNOWN_SERVICE",
  "EVENT_ID_CONFLICT",
]);

interface EventCase {
  name: string;
  raw?: string;
  event?: unknown;
  expect: { status: string; code?: string };
}

const fixtures = read("fixtures/events.json") as { cases: EventCase[] };

for (const fixture of fixtures.cases) {
  const { code } = fixture.expect;
  if (code !== undefined && NOT_SCHEMA_CODES.has(code)) continue;
  test(`schema agrees: ${fixture.name}`, () => {
    const event =
      fixture.raw === undefined ? fixture.event : JSON.parse(fixture.raw);
    const valid = eventSchema(event);
    const expected =
      fixture.expect.status === "valid" ||
      fixture.name in SCHEMA_CANNOT_EXPRESS;
    assert.equal(valid, expected, JSON.stringify(eventSchema.errors));
  });
}

test("every named exception is a fixture that the validator rejects", () => {
  for (const name of Object.keys(SCHEMA_CANNOT_EXPRESS)) {
    const fixture = fixtures.cases.find((candidate) => candidate.name === name);
    assert.equal(fixture?.expect.status, "rejected", name);
  }
});

test("plain-text patterns exclude exactly the checked-in format characters", () => {
  const { ranges } = read("data/format-characters.json") as {
    ranges: [string, string][];
  };
  const toPatternEscape = (hex: string) => {
    const codePoint = Number.parseInt(hex, 16);
    return codePoint <= 0xffff
      ? `\\u${codePoint.toString(16).padStart(4, "0")}`
      : `\\u{${codePoint.toString(16)}}`;
  };
  const format = ranges
    .map(([first, last]) =>
      first === last
        ? toPatternEscape(first)
        : `${toPatternEscape(first)}-${toPatternEscape(last)}`,
    )
    .join("");
  const expected = `^[^\\u0000-\\u001f\\u007f-\\u009f\\u2028\\u2029${format}]*$`;
  const patterns: string[] = [];
  const collect = (value: unknown): void => {
    if (Array.isArray(value)) value.forEach(collect);
    else if (typeof value === "object" && value !== null) {
      for (const [key, child] of Object.entries(value)) {
        if (
          key === "pattern" &&
          typeof child === "string" &&
          child.startsWith("^[^")
        ) {
          patterns.push(child);
        } else collect(child);
      }
    }
  };
  collect(read("schemas/event.v1.json"));
  // id, correlationid, subject, causationid, tracestate, string sequence and extension strings.
  assert.equal(patterns.length, 7);
  for (const pattern of patterns) assert.equal(pattern, expected);
});

test("the request schema requires exactly a non-empty events array", () => {
  assert.equal(requestSchema({ events: [{}] }), true);
  assert.equal(requestSchema({ events: [] }), false);
  assert.equal(requestSchema({ events: [{}], batch: 1 }), false);
  assert.equal(requestSchema({ events: {} }), false);
  assert.equal(
    requestSchema({ events: Array.from({ length: 101 }, () => ({})) }),
    false,
  );
});

test("the response schema describes accepted, duplicate and rejected items", () => {
  const response = {
    requestId: "0194f1a2-7e2a-7a5a-8a21-3f8a6e4e9999",
    accepted: 1,
    duplicates: 1,
    rejected: 1,
    items: [
      {
        index: 0,
        eventId: "a",
        status: "accepted",
        recordId: "0194f1a2-7e2a-7a5a-8a21-3f8a6e4e0001",
      },
      {
        index: 1,
        eventId: "b",
        status: "duplicate",
        recordId: "0194f1a2-7e2a-7a5a-8a21-3f8a6e4e0002",
      },
      { index: 2, status: "rejected", code: "AMBIGUOUS_DATA", path: "/data" },
    ],
  };
  assert.equal(
    responseSchema(response),
    true,
    JSON.stringify(responseSchema.errors),
  );
  assert.equal(
    responseSchema({
      ...response,
      items: [{ index: 0, status: "rejected", code: "NOPE", path: "" }],
    }),
    false,
  );
});

test("the sample-commerce data schemas accept the specification's examples", () => {
  const cases: [string, unknown][] = [
    [
      "order.created",
      {
        orderId: "ord_12345",
        customerRef: "cust_678",
        currency: "INR",
        amountMinor: 129900,
        itemCount: 2,
      },
    ],
    [
      "payment.captured",
      {
        orderId: "ord_12345",
        paymentRef: "pay_1",
        currency: "INR",
        amountMinor: 129900,
      },
    ],
    ["order.completed", { orderId: "ord_12345" }],
  ];
  for (const [type, data] of cases) {
    const validate = ajv.compile(
      read(`schemas/sample-commerce/${type}.v1.json`) as object,
    );
    assert.equal(
      validate(data),
      true,
      `${type}: ${JSON.stringify(validate.errors)}`,
    );
    assert.equal(
      validate({ ...(data as object), email: "a@example.com" }),
      false,
      type,
    );
  }
});
