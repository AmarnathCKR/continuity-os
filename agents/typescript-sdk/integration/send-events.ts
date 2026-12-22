import { ContinuityClient } from "../src/index.ts";

/**
 * Sends events to a real gateway, for the gateway's integration tests. It reads SDK_TEST_URL and
 * SDK_TEST_TOKEN, and prints each outcome as JSON.
 * Usage: node integration/send-events.ts <number of events>
 */
const count = Number(process.argv[2]);
const { SDK_TEST_URL: url = "", SDK_TEST_TOKEN: token = "" } = process.env;
const client = new ContinuityClient({ url, token, source: "/sdk-test" });
const event = { type: "order.created", correlationId: "sdk-1" };
const sending = Array.from({ length: count }, (_, n) =>
  client.send({ ...event, data: { n } }),
);
sending.push(client.send({ ...event, type: "Not Valid", data: {} }));
// The same event in a later request, as after a lost response.
const repeated = {
  ...event,
  id: "repeated",
  time: "2026-12-22T10:00:00Z",
  data: {},
};
sending.push(client.send(repeated));
await client.flush();
sending.push(client.send(repeated));
await client.close();
console.log(JSON.stringify(await Promise.all(sending)));
