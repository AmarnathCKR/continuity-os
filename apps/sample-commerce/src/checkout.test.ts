import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { Ajv2020 } from "ajv/dist/2020.js";
import { checkout } from "./checkout.ts";

test("a checkout is three events in order, each caused by the one before", () => {
  const start = new Date("2026-12-22T10:00:00Z");
  const events = checkout(start);
  assert.deepEqual(
    events.map(({ type, sequence }) => [type, sequence]),
    [
      ["com.continuityos.order.created", 1],
      ["com.continuityos.payment.captured", 2],
      ["com.continuityos.order.completed", 3],
    ],
  );
  assert.equal(
    new Set(events.map(({ correlationId }) => correlationId)).size,
    1,
  );
  assert.deepEqual(
    events.map(({ causationId }) => causationId),
    [undefined, events[0]?.id, events[1]?.id],
  );
  const times = events.map(({ time }) => (time as Date).getTime());
  assert.equal(times[0], start.getTime());
  assert.ok(times.every((time, i) => i === 0 || time > (times[i - 1] ?? 0)));
  assert.ok((times[2] ?? 0) <= start.getTime() + 3_000);
});

test("checkouts share nothing", () => {
  const [a, b] = [checkout(new Date()), checkout(new Date())];
  const values = (events: typeof a) =>
    events.flatMap(({ id, correlationId, subject }) => [
      id,
      correlationId,
      subject,
    ]);
  assert.equal(
    values(a).some((value) => values(b).includes(value)),
    false,
  );
});

test("each event's data matches the schema it names", () => {
  const ajv = new Ajv2020({ strict: true });
  for (const { type, dataSchema, data } of checkout(new Date())) {
    const file = `${type.replace("com.continuityos.", "")}.v1.json`;
    const schema = JSON.parse(
      readFileSync(
        new URL(
          `../../../packages/event-schema/schemas/sample-commerce/${file}`,
          import.meta.url,
        ),
        "utf8",
      ),
    );
    assert.equal(schema.$id, dataSchema);
    const validate = ajv.compile(schema);
    assert.equal(validate(data), true, JSON.stringify(validate.errors));
  }
});
