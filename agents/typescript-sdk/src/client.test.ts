import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import {
  createServer,
  type IncomingHttpHeaders,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { type TestContext, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { inspect, promisify } from "node:util";
import { validateRequest } from "@continuityos/event-schema";
import { type ClientOptions, ContinuityClient, type Outcome } from "./index.ts";

const TOKEN = `cos_agent_${"t0Ken-_".repeat(6)}x`;
const SCOPE = {
  tenantId: "0194f1a2-0000-7000-8000-0000000000a1",
  projectId: "0194f1a2-0000-7000-8000-0000000000a2",
  systemId: "0194f1a2-0000-7000-8000-0000000000a3",
  environmentId: "0194f1a2-0000-7000-8000-0000000000a4",
  serviceId: null,
  linkedServiceIds: ["0194f1a2-0000-7000-8000-0000000000b5"],
};
const EVENT = { type: "order.created", correlationId: "c-1", data: { n: 1 } };

const recordIdOf = (n: number) =>
  `0194f1a2-0000-7000-8000-00000000000${n % 10}`;

interface Request {
  body: string;
  headers: IncomingHttpHeaders;
  url: string | undefined;
}
type Answer = (response: ServerResponse, handled: () => string) => void;

/**
 * A gateway in memory. It judges events with the real validator and stores them by identity. Each entry of
 * `script` answers one request in place of it; `handled` stores the events and returns the true answer.
 */
async function gateway(t: TestContext, script: Answer[] = []) {
  const requests: Request[] = [];
  const stored = new Map<string, { recordId: string; hash: string }>();
  const handle = (body: string): string => {
    const result = validateRequest(Buffer.from(body), {
      scope: SCOPE,
      receivedAt: new Date(),
    });
    assert.ok(result.ok, "the SDK sent a request that is refused whole");
    const items = result.events.map((item) => {
      if (item.status !== "valid") return item;
      const { id, contentHash: hash } = item.event;
      const known = stored.get(id);
      if (known && known.hash !== hash)
        return {
          index: item.index,
          eventId: id,
          status: "rejected",
          code: "EVENT_ID_CONFLICT",
          path: "/id",
        };
      const recordId = known?.recordId ?? recordIdOf(stored.size);
      stored.set(id, { recordId, hash });
      return {
        index: item.index,
        eventId: id,
        status: known ? "duplicate" : "accepted",
        recordId,
      };
    });
    return JSON.stringify({ items });
  };
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => {
      const body = Buffer.concat(chunks).toString();
      requests.push({ body, headers: request.headers, url: request.url });
      const answer = script.shift();
      if (answer) answer(response, () => handle(body));
      else response.end(handle(body));
    });
  });
  await new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve()),
  );
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const client = (options: Partial<ClientOptions> = {}) => {
    const created = new ContinuityClient({
      url,
      token: TOKEN,
      source: "/checkout",
      flushIntervalMs: 5,
      retryBaseMs: 1,
      retryMaxMs: 5,
      ...options,
    });
    t.after(() => created.close({ timeoutMs: 1 }));
    return created;
  };
  return { url, requests, stored, client };
}

const status =
  (code: number, headers: Record<string, string> = {}, body = ""): Answer =>
  (response) =>
    response.writeHead(code, headers).end(body);
const dropped: Answer = (response) => response.destroy();
const eventsOf = (request: Request | undefined) =>
  (JSON.parse(request?.body ?? "") as { events: Record<string, unknown>[] })
    .events;

test("events sent together share one request, and each gets its own outcome", async (t) => {
  const { client, requests, stored } = await gateway(t);
  const sdk = client();
  const outcomes = await Promise.all([
    sdk.send(EVENT),
    sdk.send({ ...EVENT, type: "Not Valid" }),
    sdk.send({ ...EVENT, data: { text: "\ud800" } }),
    sdk.send({ ...EVENT, id: "own-id" }),
  ]);
  assert.equal(requests.length, 1);
  assert.equal(requests[0]?.url, "/ingest/v1/events");
  assert.equal(requests[0]?.headers.authorization, `Bearer ${TOKEN}`);
  assert.equal(requests[0]?.headers["content-type"], "application/json");
  assert.equal(stored.size, 2);
  const ids = eventsOf(requests[0]).map(({ id }) => id as string);
  assert.deepEqual(outcomes, [
    {
      delivered: true,
      status: "accepted",
      eventId: ids[0],
      recordId: recordIdOf(0),
    },
    {
      delivered: false,
      status: "rejected",
      eventId: ids[1],
      code: "INVALID_ATTRIBUTE",
      path: "/type",
    },
    {
      delivered: false,
      status: "rejected",
      eventId: ids[2],
      code: "INVALID_JSON",
      path: "/data/text",
    },
    {
      delivered: true,
      status: "accepted",
      eventId: "own-id",
      recordId: recordIdOf(1),
    },
  ]);
});

test("every attribute is sent under its CloudEvents name, and extensions cannot replace one", async (t) => {
  const { client, requests } = await gateway(t);
  const outcome = await client({ serviceId: SCOPE.linkedServiceIds[0] }).send({
    id: "e-1",
    type: "order.created",
    source: "/other",
    time: new Date("2026-12-22T10:00:00.5Z"),
    correlationId: "c-1",
    causationId: "e-0",
    subject: "order/1",
    dataSchema: "https://example.test/order.json",
    sequence: 7,
    traceparent: "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01",
    tracestate: "a=b",
    extensions: {
      region: "eu",
      id: "replaced",
      type: "replaced",
      ...({ toJSON: () => undefined } as object),
    },
    data: { total: 5 },
  });
  assert.equal(outcome.delivered, true);
  assert.deepEqual(eventsOf(requests[0]), [
    {
      specversion: "1.0",
      id: "e-1",
      type: "order.created",
      source: "/other",
      time: "2026-12-22T10:00:00.500Z",
      correlationid: "c-1",
      causationid: "e-0",
      subject: "order/1",
      dataschema: "https://example.test/order.json",
      sequence: 7,
      traceparent: "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01",
      tracestate: "a=b",
      serviceid: SCOPE.linkedServiceIds[0],
      region: "eu",
      data: { total: 5 },
    },
  ]);
});

test("a response lost after the commit is retried with the same bytes, and duplicate is success", async (t) => {
  const { client, requests, stored } = await gateway(t, [
    (response, handled) => {
      handled();
      response.destroy();
    },
    // Lost halfway through the body.
    (response, handled) => {
      const answer = handled();
      response.writeHead(200, { "content-length": answer.length });
      response.write(answer.slice(0, 10), () => response.destroy());
    },
  ]);
  const sdk = client();
  const data = { n: 1 };
  const sending = [sdk.send({ ...EVENT, data }), sdk.send(EVENT)];
  // The event was copied when it was sent.
  data.n = 2;
  const outcomes = await Promise.all(sending);
  assert.deepEqual(
    outcomes.map((outcome) => [outcome.delivered, outcome.status]),
    [
      [true, "duplicate"],
      [true, "duplicate"],
    ],
  );
  assert.equal(stored.size, 2);
  assert.equal(requests.length, 3);
  assert.equal(new Set(requests.map(({ body }) => body)).size, 1);
  assert.deepEqual(eventsOf(requests[0])[0]?.data, { n: 1 });
});

for (const [name, answer] of [
  ["a dropped connection", dropped],
  ["408", status(408)],
  ["429", status(429, { "retry-after": "0" })],
  ["500", status(500)],
  ["503", status(503)],
  ["a 200 that is not the gateway's", status(200, {}, "<html>")],
  [
    "a 200 for other events",
    status(
      200,
      {},
      `{"items":[{"index":0,"eventId":"x","status":"accepted","recordId":"${recordIdOf(0)}"}]}`,
    ),
  ],
  ["a 200 with too few items", status(200, {}, `{"items":[]}`)],
  [
    "an endless answer",
    (response) => {
      response.on("error", () => {});
      response.on("close", () =>
        assert.ok(
          (response.socket?.bytesWritten ?? 0) < 64 << 20,
          "the client read on",
        ),
      );
      const more = () => {
        while (!response.destroyed && response.write("x".repeat(65_536)));
      };
      response.on("drain", more);
      more();
    },
  ],
] as [string, Answer][])
  test(`${name} is retried`, async (t) => {
    const { client, requests } = await gateway(t, [answer]);
    // Longer than the test may take, so that the timeout cannot be what ends an attempt.
    const sdk = client({ requestTimeoutMs: 600_000 });
    assert.equal((await sdk.send(EVENT)).status, "accepted");
    assert.equal(requests.length, 2);
  });

for (const code of [301, 307, 400, 401, 403, 404, 411, 413, 415])
  test(`${code} is not retried`, async (t) => {
    const requestId = "0194f1a2-0000-7000-8000-0000000000c1";
    const { client, requests, url } = await gateway(t, [
      status(
        code,
        { location: "/elsewhere" },
        JSON.stringify({
          error: { code: "SOME_CODE", message: "m", requestId },
        }),
      ),
    ]);
    const outcome = await client({ url: `${url}/` }).send({
      ...EVENT,
      id: "e",
    });
    assert.deepEqual(outcome, {
      delivered: false,
      status: "failed",
      eventId: "e",
      reason: "http",
      httpStatus: code,
      code: "SOME_CODE",
      requestId,
    });
    assert.equal(requests.length, 1);
  });

test("retries end after maxRetryAttempts, and the next events are still sent", async (t) => {
  const { client, requests } = await gateway(t, [
    dropped,
    dropped,
    dropped,
    status(503),
    status(503),
    status(503),
  ]);
  const sdk = client({ maxRetryAttempts: 2 });
  const first = await sdk.send({ ...EVENT, id: "e-1" });
  assert.deepEqual(first, {
    delivered: false,
    status: "failed",
    eventId: "e-1",
    reason: "network",
  });
  assert.equal(requests.length, 3);
  const second = await sdk.send({ ...EVENT, id: "e-2" });
  assert.deepEqual(second, {
    delivered: false,
    status: "failed",
    eventId: "e-2",
    reason: "http",
    httpStatus: 503,
  });
  assert.equal(requests.length, 6);
  assert.equal((await sdk.send(EVENT)).status, "accepted");
});

test("a gateway that does not answer in time is a network failure", async (t) => {
  const { client, requests } = await gateway(t, [() => {}]);
  assert.equal(
    (await client({ requestTimeoutMs: 50 }).send(EVENT)).status,
    "accepted",
  );
  assert.equal(requests.length, 2);
});

test("Retry-After is respected, in seconds and as a date, and one beyond five minutes ends the retries", async (t) => {
  const { client, requests } = await gateway(t, [
    status(429, { "retry-after": "1" }),
    (response) =>
      status(503, {
        "retry-after": new Date(Date.now() + 2_000).toUTCString(),
      })(response, () => ""),
    status(429, { "retry-after": "3600" }),
  ]);
  const sdk = client();
  const start = performance.now();
  const outcome = await sdk.send(EVENT);
  const elapsed = performance.now() - start;
  // One second, then one to two: an HTTP date has whole seconds.
  assert.ok(elapsed >= 1_990, `${elapsed}`);
  assert.deepEqual(
    outcome.delivered || outcome.status !== "failed" || outcome.httpStatus,
    429,
  );
  assert.equal(requests.length, 3);
});

test("a full buffer refuses new events until there is room", async (t) => {
  let release = () => {};
  const { client, requests } = await gateway(t, [
    (response, handled) => {
      release = () => response.end(handled());
    },
  ]);
  const refused: Outcome[] = [];
  const sdk = client({
    maxBufferedEvents: 2,
    onUndelivered: (outcome) => {
      refused.push(outcome);
      throw new Error("application bug");
    },
  });
  const held = [sdk.send(EVENT), sdk.send(EVENT)];
  // Events being sent count too.
  while (requests.length === 0) await delay(1);
  const outcome = await sdk.send({ ...EVENT, id: "e-3" });
  assert.deepEqual(outcome, {
    delivered: false,
    status: "failed",
    eventId: "e-3",
    reason: "buffer_full",
  });
  assert.deepEqual(refused, [outcome]);
  release();
  await Promise.all(held);
  assert.equal((await sdk.send(EVENT)).status, "accepted");

  const small = client({ maxBufferedBytes: 1_000 });
  const reasons = await Promise.all(
    [1, 2, 3].map(() =>
      small.send({ ...EVENT, data: { text: "x".repeat(300) } }),
    ),
  );
  assert.deepEqual(
    reasons.map((o) => (o.status === "failed" ? o.reason : o.status)),
    ["accepted", "accepted", "buffer_full"],
  );
});

test("a batch holds at most 100 events and 1 MiB", async (t) => {
  const { client, requests, stored } = await gateway(t);
  const sdk = client();
  const many = Array.from({ length: 250 }, () => sdk.send(EVENT));
  // The largest events, filled with a character of three bytes.
  const large = Array.from({ length: 9 }, () =>
    sdk.send({ ...EVENT, data: { text: "\u20ac".repeat(87_200) } }),
  );
  const outcomes = await Promise.all([...many, ...large]);
  assert.ok(outcomes.every(({ delivered }) => delivered));
  assert.equal(stored.size, 259);
  for (const request of requests) {
    assert.ok(eventsOf(request).length <= 100);
    assert.ok(Buffer.byteLength(request.body) <= 1_048_576);
  }
  assert.equal(requests.length, 5);
});

test("an event that cannot be sent fails alone and never throws", async (t) => {
  const { client, requests } = await gateway(t);
  const sdk = client();
  const circular: { self?: object } = {};
  circular.self = circular;
  const reason = async (event: unknown) => {
    const outcome = await sdk.send(event as typeof EVENT);
    return outcome.status === "failed" && outcome.reason;
  };
  assert.equal(await reason({ ...EVENT, data: circular }), "not_serializable");
  assert.equal(await reason({ ...EVENT, data: { n: 1n } }), "not_serializable");
  assert.equal(
    await reason({ ...EVENT, time: new Date(Number.NaN) }),
    "not_serializable",
  );
  assert.equal(await reason(undefined), "not_serializable");
  assert.equal(
    await reason({
      ...EVENT,
      data: {
        toJSON: () => {
          throw new Error("application bug");
        },
      },
    }),
    "not_serializable",
  );
  assert.equal(
    await reason({ ...EVENT, data: { text: "x".repeat(262_144) } }),
    "event_too_large",
  );
  assert.equal(requests.length, 0);
});

test("an async callback that rejects does not end the process", async (t) => {
  const { client } = await gateway(t, [status(401), status(401)]);
  let called = 0;
  // An unhandled rejection fails the test run.
  const sdk = client({
    onUndelivered: async () => {
      called++;
      throw new Error("application bug");
    },
  });
  assert.equal((await sdk.send(EVENT)).status, "failed");
  await delay(10);
  assert.equal((await sdk.send(EVENT)).status, "failed");
  assert.equal(called, 2);
});

test("a refusal that arrives before the body is sent is still read", async (t) => {
  // Like the gateway, which answers and closes without reading the body of a refused request.
  const server = createServer((request, response) => {
    request.pause();
    response
      .writeHead(429, { "retry-after": "3600", connection: "close" })
      .end();
    setTimeout(() => request.destroy(), 200);
  });
  await new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve()),
  );
  t.after(() => server.close());
  const sdk = new ContinuityClient({
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    token: TOKEN,
    source: "/s",
  });
  const data = { text: "x".repeat(260_000) };
  const outcomes = await Promise.all(
    [1, 2, 3, 4].map(() => sdk.send({ ...EVENT, data })),
  );
  for (const outcome of outcomes)
    assert.equal(outcome.status === "failed" && outcome.httpStatus, 429);
});

test("close waits without limit if asked, and refuses a time it cannot use", async (t) => {
  const { client } = await gateway(t, [
    (response, handled) => setTimeout(() => response.end(handled()), 100),
  ]);
  const sdk = client();
  const event = sdk.send(EVENT);
  for (const timeoutMs of [Number.NaN, -1, 2 ** 31])
    await assert.rejects(sdk.close({ timeoutMs }), TypeError);
  await sdk.close({ timeoutMs: Number.POSITIVE_INFINITY });
  assert.equal((await event).status, "accepted");
});

test("close sends what is queued, then refuses events", async (t) => {
  const { client, stored } = await gateway(t);
  const sdk = client({ flushIntervalMs: 60_000 });
  const queued = sdk.send(EVENT);
  await sdk.close();
  assert.equal((await queued).status, "accepted");
  assert.equal(stored.size, 1);
  const late = await sdk.send(EVENT);
  assert.equal(late.status === "failed" && late.reason, "closed");
});

for (const [name, answer] of [
  ["being sent", () => {}],
  ["waiting for a retry", status(429, { "retry-after": "60" })],
] as [string, Answer][])
  test(`close gives up on events ${name} when its time is over`, async (t) => {
    const { client } = await gateway(t, [answer]);
    const sdk = client();
    const events = Array.from({ length: 101 }, () => sdk.send(EVENT));
    const start = performance.now();
    await sdk.close({ timeoutMs: 100 });
    assert.ok(performance.now() - start < 5_000);
    for (const outcome of await Promise.all(events))
      assert.equal(outcome.status === "failed" && outcome.reason, "closed");
  });

test("the process stays alive until events are sent, and no longer", async (t) => {
  const { url, stored } = await gateway(t);
  const { stdout } = await promisify(execFile)(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
      import { ContinuityClient } from ${JSON.stringify(new URL("./index.ts", import.meta.url).href)};
      const client = new ContinuityClient({ url: ${JSON.stringify(url)}, token: ${JSON.stringify(TOKEN)}, source: "/s" });
      void client.send({ type: "order.created", correlationId: "c", data: {} });
      console.log("end of program");`,
    ],
    { timeout: 8_000 },
  );
  assert.equal(stdout.trim(), "end of program");
  assert.equal(stored.size, 1);
});

test("the token never reaches a proxy from the environment", async (t) => {
  const { url, stored } = await gateway(t);
  const proxied: string[] = [];
  const proxy = createServer((request, response) => {
    proxied.push(`${request.method} ${request.url}`);
    response.end();
  });
  proxy.on("connect", (request, socket) => {
    proxied.push(`CONNECT ${request.url}`);
    // An answer: fetch tries again without end if the connection just closes.
    socket.end("HTTP/1.1 403 Forbidden\r\ncontent-length: 0\r\n\r\n");
  });
  await new Promise<void>((resolve) =>
    proxy.listen(0, "127.0.0.1", () => resolve()),
  );
  t.after(() => proxy.close());
  const address = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
  const { stdout } = await promisify(execFile)(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
      import { ContinuityClient } from ${JSON.stringify(new URL("./index.ts", import.meta.url).href)};
      const client = new ContinuityClient({ url: ${JSON.stringify(url)}, token: ${JSON.stringify(TOKEN)}, source: "/s", maxRetryAttempts: 0 });
      const outcome = await client.send({ type: "order.created", correlationId: "c", data: {} });
      // Shows that the settings do reach this process.
      await fetch(${JSON.stringify(url)}).catch(() => {});
      console.log(outcome.status);`,
    ],
    {
      timeout: 8_000,
      env: {
        ...process.env,
        NODE_USE_ENV_PROXY: "1",
        HTTP_PROXY: address,
        HTTPS_PROXY: address,
        NO_PROXY: "",
      },
    },
  );
  assert.equal(stdout.trim(), "accepted");
  assert.equal(stored.size, 1);
  assert.equal(proxied.length, 1, `${proxied}`);
});

test("the token appears in no error, outcome or output", async (t) => {
  const { client, url } = await gateway(t, [
    // A gateway that echoes what it was sent.
    (response) =>
      response.writeHead(400).end(
        JSON.stringify({
          error: { code: TOKEN, requestId: TOKEN, message: TOKEN },
        }),
      ),
    dropped,
    // The same in answers that look right. A rejection still counts, without its path.
    ...["code", "path"].map(
      (field): Answer =>
        (response) =>
          response.end(
            JSON.stringify({
              items: [
                {
                  index: 0,
                  status: "rejected",
                  code: "INVALID_ATTRIBUTE",
                  path: "/x",
                  [field]: TOKEN,
                },
              ],
            }),
          ),
    ),
    (response) =>
      response.end(
        JSON.stringify({
          items: [{ index: 0, status: "accepted", recordId: TOKEN }],
        }),
      ),
  ]);
  const seen: unknown[] = [];
  for (const method of ["log", "info", "warn", "error", "debug"] as const)
    t.mock.method(console, method, (...args: unknown[]) => seen.push(args));
  const sdk = client({
    maxRetryAttempts: 0,
    onUndelivered: (outcome) => seen.push(outcome),
  });
  const outcomes: Outcome[] = [];
  for (let i = 0; i < 5; i++) outcomes.push(await sdk.send(EVENT));
  assert.deepEqual(
    outcomes.map(({ status }) => status),
    ["failed", "failed", "failed", "rejected", "failed"],
  );
  seen.push(outcomes);
  seen.push(sdk, JSON.stringify(sdk), Object.entries(sdk));
  for (const bad of [
    { token: `${TOKEN}\n` },
    { token: `x${TOKEN}` },
    { url: `http://${TOKEN}@127.0.0.1` },
    { url: `not a url ${TOKEN}` },
    { url: `${url}?token=${TOKEN}` },
  ])
    assert.throws(
      () => client(bad),
      (error) => {
        seen.push(error, (error as Error).stack);
        return error instanceof TypeError;
      },
    );
  const text = inspect(seen, { depth: null, showHidden: true });
  assert.ok(text.includes("not an agent token"));
  assert.equal(text.includes(TOKEN.slice(10)), false);
});

test("the token goes only over HTTPS or to this machine", () => {
  const create = (url: string) =>
    new ContinuityClient({ url, token: TOKEN, source: "/s" });
  for (const url of [
    "https://ingest.example.test",
    "http://localhost:8090",
    "http://127.0.0.1:8090",
    "http://[::1]:8090/base/",
  ])
    create(url);
  for (const url of [
    "http://ingest.example.test",
    "http://10.0.0.1",
    "http://127.0.0.1.example.test",
    "http://localhost.example.test",
    "ftp://127.0.0.1",
    "127.0.0.1:8090",
    "",
  ])
    assert.throws(() => create(url), TypeError, url);
});

test("INGEST_MAX_RETRY_ATTEMPTS sets the retries, and options that cannot work are refused", async (t) => {
  t.after(() => {
    delete process.env.INGEST_MAX_RETRY_ATTEMPTS;
  });
  const { client, requests } = await gateway(t, [
    dropped,
    dropped,
    dropped,
    dropped,
  ]);
  process.env.INGEST_MAX_RETRY_ATTEMPTS = "1";
  assert.equal((await client().send(EVENT)).status, "failed");
  assert.equal(requests.length, 2);
  // The option wins.
  await client({ maxRetryAttempts: 0 }).send(EVENT);
  assert.equal(requests.length, 3);
  for (const value of ["", "-1", "21", "1.5", "many"]) {
    process.env.INGEST_MAX_RETRY_ATTEMPTS = value;
    assert.throws(() => client(), /INGEST_MAX_RETRY_ATTEMPTS/);
  }
  delete process.env.INGEST_MAX_RETRY_ATTEMPTS;
  for (const options of [
    { maxBufferedEvents: 0 },
    { flushIntervalMs: Number.NaN },
    { requestTimeoutMs: 2 ** 31 },
    { source: "" },
  ])
    assert.throws(() => client(options), TypeError);
  const template = readFileSync(
    new URL("../../../.env.example", import.meta.url),
    "utf8",
  );
  assert.match(template, /^INGEST_MAX_RETRY_ATTEMPTS=5$/m);
});

test("the package has no runtime dependencies", () => {
  const manifest = JSON.parse(
    readFileSync(
      fileURLToPath(new URL("../package.json", import.meta.url)),
      "utf8",
    ),
  );
  assert.equal(manifest.dependencies, undefined);
});
