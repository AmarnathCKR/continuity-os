import assert from "node:assert/strict";
import { once } from "node:events";
import { type AddressInfo, connect } from "node:net";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { trace } from "@opentelemetry/api";
import { z } from "zod";
import type { App } from "./app.ts";
import { AppError, type ErrorEnvelope, errorEnvelope } from "./errors.ts";
import { createTestApp } from "./testing.ts";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SECRET = "known-test-secret";

/** Routes that exist only in tests, covering the ways a handler can behave. */
function addTestRoutes(app: App): void {
  const item = z.object({ id: z.string() });
  app.post(
    "/test/items/:id",
    {
      schema: {
        params: z.object({ id: z.string().max(50) }),
        querystring: z.strictObject({ token: z.string().optional() }),
        body: z.strictObject({
          name: z.string().max(20),
          password: z.string().optional(),
        }),
        response: { 201: item, default: errorEnvelope },
      },
    },
    async (_request, reply) =>
      reply.code(201).send({
        id: trace.getActiveSpan()?.spanContext().traceId ?? "no active trace",
        internalNote: SECRET,
      } as z.infer<typeof item>),
  );
  app.get("/test/crash", async () => {
    throw Object.assign(
      new Error(`SELECT failed at /srv/db.ts using ${SECRET}`, {
        cause: new Error(`password ${SECRET}`),
      }),
      { code: "XX000", statusCode: 400 },
    );
  });
  app.get("/test/log-error", async (request) => {
    request.log.error(new Error(SECRET));
    request.log.error({ err: new Error(SECRET) });
    request.log.info({ password: SECRET, headers: request.headers }, "note");
    return "ok";
  });
  app.get(
    "/test/bad-response",
    { schema: { response: { 200: item, default: errorEnvelope } } },
    async () => ({ id: 42 }) as unknown as z.infer<typeof item>,
  );
  app.get("/test/slow", async () => {
    await delay(600);
    return "late";
  });
}

function portOf(app: App): number {
  return (app.server.address() as AddressInfo).port;
}

function assertEnvelope(
  body: string,
  code: string,
  requestId: unknown,
): ErrorEnvelope {
  const envelope = errorEnvelope.parse(JSON.parse(body));
  assert.equal(envelope.error.code, code);
  assert.equal(envelope.error.requestId, requestId);
  return envelope;
}

test("health checks succeed and carry a request ID", async (t) => {
  const { app, close } = await createTestApp();
  t.after(close);
  for (const path of ["live", "ready"]) {
    const response = await app.inject(`/api/v1/health/${path}`);
    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.json(), { status: "ok" });
    assert.match(String(response.headers["x-request-id"]), UUID);
  }
});

test("readiness fails when a dependency is unavailable", async (t) => {
  const { app, close } = await createTestApp({}, undefined, {
    checkReadiness: async () => {
      throw new AppError("SERVICE_UNAVAILABLE");
    },
  });
  t.after(close);
  const ready = await app.inject("/api/v1/health/ready");
  assert.equal(ready.statusCode, 503);
  assertEnvelope(
    ready.body,
    "SERVICE_UNAVAILABLE",
    ready.headers["x-request-id"],
  );
  // Liveness must not depend on others, or an outage would restart a healthy process.
  assert.equal((await app.inject("/api/v1/health/live")).statusCode, 200);
});

test("a client request ID is kept only when it is a UUID", async (t) => {
  const { app, close } = await createTestApp();
  t.after(close);
  const id = "0193d5f0-1111-7abc-8def-0123456789ab";
  const send = async (value: string) =>
    (
      await app.inject({
        url: "/api/v1/health/live",
        headers: { "x-request-id": value },
      })
    ).headers["x-request-id"];
  assert.equal(await send(id), id);
  assert.match(String(await send("forged\tlog line")), UUID);
});

test("each failure uses the standard envelope and a stable code", async (t) => {
  const { app, close } = await createTestApp({}, addTestRoutes);
  t.after(close);
  const url = "/test/items/1";
  const json = { "content-type": "application/json" };
  const cases = [
    [{ url: "/missing" }, 404, "NOT_FOUND"],
    [{ url: "/bad/%E0%A4%A" }, 400, "MALFORMED_REQUEST"],
    [
      { method: "POST", url, headers: json, payload: "{" },
      400,
      "MALFORMED_REQUEST",
    ],
    [
      { method: "POST", url, headers: json, payload: "" },
      400,
      "MALFORMED_REQUEST",
    ],
    [
      {
        method: "POST",
        url,
        headers: { "content-type": "text/csv" },
        payload: "a",
      },
      415,
      "UNSUPPORTED_MEDIA_TYPE",
    ],
    [
      { method: "POST", url, payload: { name: "x".repeat(70_000) } },
      413,
      "PAYLOAD_TOO_LARGE",
    ],
    [{ method: "POST", url, payload: { name: 1 } }, 400, "VALIDATION_FAILED"],
    [{ url: "/test/bad-response" }, 500, "INTERNAL_ERROR"],
    // The error's own 400 status must not be trusted.
    [{ url: "/test/crash" }, 500, "INTERNAL_ERROR"],
  ] as const;
  for (const [request, status, code] of cases) {
    const response = await app.inject(request);
    assert.equal(response.statusCode, status, code);
    assertEnvelope(response.body, code, response.headers["x-request-id"]);
    assert.doesNotMatch(response.body, /SELECT|\.ts|stack|known-test-secret/);
  }
});

test("validation errors name the field but not its value", async (t) => {
  const { app, close } = await createTestApp({}, addTestRoutes);
  t.after(close);
  const response = await app.inject({
    method: "POST",
    url: "/test/items/1",
    payload: { name: SECRET.repeat(3), tenantId: "other" },
  });
  const { error } = errorEnvelope.parse(response.json());
  assert.deepEqual(error.details, [
    { path: "body.name", code: "too_big" },
    { path: "body", code: "unrecognized_keys" },
  ]);
  assert.ok(!response.body.includes(SECRET));
});

test("response fields missing from the schema are not sent", async (t) => {
  const { app, close } = await createTestApp({}, addTestRoutes);
  t.after(close);
  const response = await app.inject({
    method: "POST",
    url: "/test/items/1",
    payload: { name: "a" },
  });
  assert.equal(response.statusCode, 201);
  assert.deepEqual(Object.keys(response.json()), ["id"]);
});

test("a handler that exceeds the time limit gets a 503", async (t) => {
  const { app, close } = await createTestApp(
    { REQUEST_TIMEOUT_MS: "100" },
    addTestRoutes,
  );
  t.after(close);
  const response = await app.inject("/test/slow");
  assert.equal(response.statusCode, 503);
  assertEnvelope(
    response.body,
    "PROCESSING_TIMEOUT",
    response.headers["x-request-id"],
  );
});

test("every documented operation declares the error envelope", async (t) => {
  const { app, close } = await createTestApp();
  t.after(close);
  const operations = Object.values(app.swagger().paths ?? {}).flatMap((path) =>
    Object.values(path as Record<string, { responses: object }>),
  );
  assert.ok(operations.length > 0);
  for (const { responses } of operations) {
    assert.match(
      JSON.stringify((responses as Record<string, unknown>).default),
      /schemas\/ErrorEnvelope"/,
    );
  }
});

test("logs never contain known secrets or raw URLs", async (t) => {
  const { app, close, rawLogs, logs } = await createTestApp(
    { LOG_LEVEL: "trace" },
    addTestRoutes,
  );
  t.after(close);
  const headers = {
    authorization: `Bearer ${SECRET}`,
    cookie: `session=${SECRET}`,
    "x-csrf-token": SECRET,
  };
  const payload = { name: "a", password: SECRET };
  const query = `?token=${SECRET}`;
  await app.inject({
    method: "POST",
    url: `/test/items/${SECRET}${query}`,
    headers,
    payload,
  });
  await app.inject({
    method: "POST",
    url: `/test/items/1${query}`,
    headers,
    payload: { name: 1, secret: SECRET },
  });
  await app.inject({ url: `/missing/${SECRET}${query}`, headers });
  await app.inject({ url: `/bad/${SECRET}/%E0%A4%A`, headers });
  await app.inject({ url: "/test/crash", headers });
  await app.inject({ url: "/test/bad-response", headers });
  await app.inject({ url: "/test/log-error", headers });

  assert.ok(!rawLogs().includes(SECRET), "a secret was logged");
  assert.equal(
    logs().filter((line) => "http_status" in line).length,
    7,
    "every request is logged once",
  );
  const crash = logs().find((line) => line.http_route === "/test/crash");
  const error = crash?.error as Record<string, unknown>;
  assert.equal(error.code, "XX000");
  assert.match(String(error.stack), /app\.test\.ts/);
});

test("log lines have the fields needed to trace a request", async (t) => {
  const { app, close, logs } = await createTestApp();
  t.after(close);
  const response = await app.inject("/api/v1/health/live");
  const line = logs().find((entry) => entry.http_status === 200);
  assert.ok(line);
  assert.equal(line.request_id, response.headers["x-request-id"]);
  assert.equal(line.level, "info");
  assert.equal(line.service, "control-api");
  assert.equal(line.environment, "test");
  assert.equal(line.http_route, "/api/v1/health/live");
  assert.match(String(line.trace_id), /^[0-9a-f]{32}$/);
  assert.match(String(line.timestamp), /^\d{4}-\d{2}-\d{2}T.*Z$/);
});

test("trace context continues from the caller into the handler", async (t) => {
  const { app, close, spans, logs } = await createTestApp({}, addTestRoutes);
  t.after(close);
  // A real connection and a body in two parts, because waiting for the rest can lose the context.
  const address = await app.listen({ host: "127.0.0.1", port: 0 });
  const traceId = "0af7651916cd43dd8448eb211c80319c";
  const response = await fetch(`${address}/test/items/1`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      traceparent: `00-${traceId}-b7ad6b7169203331-01`,
    },
    body: new ReadableStream({
      async start(controller) {
        const encoder = new TextEncoder();
        controller.enqueue(encoder.encode('{"name":'));
        await delay(50);
        controller.enqueue(encoder.encode('"a"}'));
        controller.close();
      },
    }),
    duplex: "half",
  });
  assert.deepEqual(await response.json(), { id: traceId });
  await delay(20);

  const [span] = spans();
  assert.equal(span?.spanContext().traceId, traceId);
  assert.equal(span?.parentSpanContext?.spanId, "b7ad6b7169203331");
  assert.equal(span?.name, "POST /test/items/:id");
  const line = logs().find((entry) => entry.http_status === 201);
  assert.equal(line?.trace_id, traceId);
});

test("an invalid trace header starts a new trace", async (t) => {
  const { app, close, spans } = await createTestApp();
  t.after(close);
  await app.inject({
    url: "/api/v1/health/live",
    headers: { traceparent: "00-not-a-trace-01" },
  });
  assert.equal(spans()[0]?.parentSpanContext, undefined);
});

test("request duration is recorded by route, status and error class", async (t) => {
  const { app, close, durations } = await createTestApp({}, addTestRoutes);
  t.after(close);
  for (const id of ["1", "2"]) {
    await app.inject({
      method: "POST",
      url: `/test/items/${id}`,
      payload: { name: "a" },
    });
  }
  await app.inject("/missing/1");
  await app.inject("/test/crash");

  const points = await durations();
  assert.ok(points.every((p) => p.name === "http.server.request.duration"));
  assert.deepEqual(
    points.map(({ attributes: a, count }) => [
      a["http.route"],
      a["http.response.status_code"],
      a["error.type"],
      count,
    ]),
    [
      // One series for both IDs: labels use the route template.
      ["/test/items/:id", 201, undefined, 2],
      [undefined, 404, "not_found", 1],
      ["/test/crash", 500, "internal", 1],
    ],
  );
});

test("a client disconnect is recorded once", async (t) => {
  const { app, close, durations, spans } = await createTestApp(
    {},
    addTestRoutes,
  );
  t.after(close);
  const address = await app.listen({ host: "127.0.0.1", port: 0 });
  await assert.rejects(
    fetch(`${address}/test/slow`, { signal: AbortSignal.timeout(100) }),
  );
  await delay(800);
  const points = await durations();
  assert.equal(points.length, 1);
  assert.equal(points[0]?.count, 1);
  assert.equal(points[0]?.attributes["error.type"], "client_disconnected");
  assert.equal(spans().length, 1);
});

test("unreadable HTTP gets the standard envelope and leaks nothing", async (t) => {
  const { app, close, rawLogs } = await createTestApp();
  t.after(close);
  await app.listen({ host: "127.0.0.1", port: 0 });
  const port = portOf(app);
  const exchange = async (request: string) => {
    const socket = connect(port, "127.0.0.1");
    let response = "";
    socket.setEncoding("utf8").on("data", (chunk) => {
      response += chunk;
    });
    socket.end(request);
    await once(socket, "close");
    return response;
  };
  for (const [request, status, code] of [
    [
      `GET / HTTP/1.1\r\nbad header ${SECRET}\r\n\r\n`,
      400,
      "MALFORMED_REQUEST",
    ],
    [
      `GET / HTTP/1.1\r\nx: ${SECRET}${"x".repeat(20_000)}\r\n\r\n`,
      431,
      "HEADERS_TOO_LARGE",
    ],
  ] as const) {
    const [head = "", body = ""] = (await exchange(request)).split("\r\n\r\n");
    assert.match(head, new RegExp(`^HTTP/1.1 ${status} `));
    assertEnvelope(body, code, /x-request-id: (\S+)/.exec(head)?.[1]);
  }
  assert.ok(!rawLogs().includes(SECRET));
});

test("requests that arrive during shutdown get a 503 envelope", async (t) => {
  const { app, close } = await createTestApp({}, addTestRoutes);
  t.after(close);
  await app.listen({ host: "127.0.0.1", port: 0 });
  const socket = connect(portOf(app), "127.0.0.1");
  let received = "";
  socket.setEncoding("utf8").on("data", (chunk) => {
    received += chunk;
  });
  const request = (path: string) =>
    socket.write(`GET ${path} HTTP/1.1\r\nHost: localhost\r\n\r\n`);

  // Both requests share one connection, so the second arrives while the server is closing.
  request("/test/slow");
  await delay(100);
  const closed = app.close();
  await delay(50);
  request("/api/v1/health/ready");
  await once(socket, "close");
  await closed;

  assert.match(received, /HTTP\/1\.1 200 OK[\s\S]*late/);
  assert.match(received, /HTTP\/1\.1 503 [\s\S]*"code":"SERVICE_UNAVAILABLE"/);
});
