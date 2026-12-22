import { randomBytes, randomInt } from "node:crypto";
import { type EventInput, uuidv7 } from "@continuityos/sdk";

const opaque = (prefix: string) =>
  `${prefix}_${randomBytes(8).toString("hex")}`;

/**
 * The events of one successful checkout, in order: each was caused by the one before. Everything in them is
 * random and refers to nobody. The first happened at `startedAt`, the last at most three seconds later.
 */
export function checkout(startedAt: Date): EventInput[] {
  const correlationId = opaque("checkout");
  const orderId = opaque("ord");
  const price = { currency: "INR", amountMinor: randomInt(100, 500_000) };
  const steps = [
    {
      name: "order.created",
      source: "/sample-commerce/order-api",
      data: {
        orderId,
        customerRef: opaque("cust"),
        ...price,
        itemCount: randomInt(1, 6),
      },
    },
    {
      name: "payment.captured",
      source: "/sample-commerce/payment-api",
      data: { orderId, paymentRef: opaque("pay"), ...price },
    },
    {
      name: "order.completed",
      source: "/sample-commerce/order-api",
      data: { orderId },
    },
  ];
  const events: EventInput[] = [];
  let time = startedAt.getTime();
  for (const [index, { name, source, data }] of steps.entries()) {
    events.push({
      id: uuidv7(time),
      type: `com.continuityos.${name}`,
      source,
      subject: `orders/${orderId}`,
      time: new Date(time),
      correlationId,
      causationId: events.at(-1)?.id,
      sequence: index + 1,
      dataSchema: `continuityos://schemas/${name.replace(".", "-")}/v1`,
      data,
    });
    time += randomInt(100, 1_500);
  }
  return events;
}
