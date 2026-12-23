import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import {
  ALLOWED_OPERATIONS,
  forwardToApi,
  isAllowed,
  MAX_BODY_BYTES,
  NOT_YET_OFFERED,
} from "./api-proxy.ts";
import { startUpstream } from "./testing.ts";

const ID = "0193d5f0-1111-7abc-8def-0123456789ab";

test("the allowlist offers exactly the documented API operations, except health checks and those not yet offered", () => {
  const document = JSON.parse(
    readFileSync(
      new URL("../../../../docs/api/openapi.json", import.meta.url),
      "utf8",
    ),
  ) as { paths: Record<string, Record<string, unknown>> };
  const documented = Object.entries(document.paths)
    .filter(([path]) => !path.includes("/health/"))
    .flatMap(([path, operations]) =>
      Object.keys(operations).map(
        (method) => `${method.toUpperCase()} ${path.replace("/api/v1", "")}`,
      ),
    );
  expect([...ALLOWED_OPERATIONS].sort()).toEqual(
    documented
      .filter((operation) => !NOT_YET_OFFERED.includes(operation))
      .sort(),
  );
  // Every exception is a real operation, so a renamed one cannot slip through.
  for (const operation of NOT_YET_OFFERED)
    expect(documented).toContain(operation);
});

describe("isAllowed", () => {
  test.each([
    ["GET", "/me"],
    ["GET", `/organizations/${ID}/members`],
    ["PATCH", `/organizations/${ID}/systems/${ID}`],
    ["POST", `/organizations/${ID}/agent-credentials/${ID}/revoke`],
  ])("%s %s is allowed", (method, path) => {
    expect(isAllowed(method, path)).toBe(true);
  });

  test.each([
    ["DELETE", `/organizations/${ID}`],
    ["GET", "/health/live"],
    ["GET", "/organizations/not-an-id"],
    ["GET", `/organizations/${ID}/../${ID}`],
    ["GET", `/organizations/${ID}%2F..%2Fmembers`],
    ["GET", `/organizations/${ID}/members/`],
    ["GET", "/admin"],
    ["DELETE", `/organizations/${ID}/agent-credentials/${ID}`],
    ["GET", `/organizations/${ID}/events/${ID}`],
  ])("%s %s is refused", (method, path) => {
    expect(isAllowed(method, path)).toBe(false);
  });
});

describe("forwardToApi", () => {
  let upstream: Awaited<ReturnType<typeof startUpstream>>;
  beforeAll(async () => {
    upstream = await startUpstream(() => ({
      status: 201,
      headers: {
        "x-request-id": ID,
        "idempotent-replayed": "true",
        "set-cookie": "upstream=1",
        "x-internal": "secret",
      },
      body: { created: true },
    }));
  });
  afterAll(() => upstream.close());

  const forward = (request: Request) =>
    forwardToApi(request, {
      path: "/organizations",
      baseUrl: upstream.baseUrl,
      accessToken: "access-token",
      timeoutMs: 2_000,
    });

  test("adds the access token and passes on only the allowed headers", async () => {
    const response = await forward(
      new Request("http://localhost:3000/api/v1/organizations?x=1", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "idempotency-key": "key-1",
          authorization: "Bearer forged",
          cookie: "__Host-Http-continuityos_session=abc",
          "x-forwarded-for": "10.0.0.1",
          traceparent:
            "00-11111111111111111111111111111111-2222222222222222-01",
          "x-csrf-token": "csrf",
        },
        body: JSON.stringify({ name: "Acme" }),
      }),
    );
    const sent = upstream.requests.at(-1);
    expect(sent?.url).toBe("/api/v1/organizations?x=1");
    expect(sent?.body).toBe('{"name":"Acme"}');
    expect(sent?.headers.authorization).toBe("Bearer access-token");
    expect(sent?.headers["idempotency-key"]).toBe("key-1");
    for (const header of ["cookie", "x-forwarded-for", "x-csrf-token"])
      expect(sent?.headers[header]).toBeUndefined();
    expect(sent?.headers.traceparent).toMatch(
      /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/,
    );
    expect(sent?.headers.traceparent).not.toContain("1111111111");

    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({ created: true });
    expect(Object.fromEntries(response.headers)).toEqual({
      "cache-control": "no-store",
      // Even if the API ever answered with HTML, it could not run scripts on the console's origin.
      "content-security-policy":
        "default-src 'none'; frame-ancestors 'none'; sandbox",
      "content-type": "application/json",
      "idempotent-replayed": "true",
      "x-request-id": ID,
    });
  });

  test("refuses a body over the limit without calling the API", async () => {
    const before = upstream.requests.length;
    const response = await forward(
      new Request("http://localhost:3000/api/v1/organizations", {
        method: "POST",
        body: "x".repeat(MAX_BODY_BYTES + 1),
      }),
    );
    expect(response.status).toBe(413);
    expect(upstream.requests).toHaveLength(before);
  });

  test("an oversized API response is refused, not passed on", async () => {
    const big = await startUpstream(() => ({ body: "x".repeat(1024 * 1024) }));
    try {
      const response = await forwardToApi(
        new Request("http://localhost:3000/api/v1/me"),
        {
          path: "/me",
          baseUrl: big.baseUrl,
          accessToken: "access-token",
          timeoutMs: 2_000,
        },
      );
      expect(response.status).toBe(502);
    } finally {
      await big.close();
    }
  });

  test.each([204, 304])(
    "a %i from the API is passed on without a body",
    async (status) => {
      const empty = await startUpstream(() => ({ status }));
      try {
        const response = await forwardToApi(
          new Request("http://localhost:3000/api/v1/me"),
          {
            path: "/me",
            baseUrl: empty.baseUrl,
            accessToken: "access-token",
            timeoutMs: 2_000,
          },
        );
        expect(response.status).toBe(status);
        expect(response.body).toBeNull();
      } finally {
        await empty.close();
      }
    },
  );

  test("an unreachable API is a 503", async () => {
    const response = await forwardToApi(
      new Request("http://localhost:3000/api/v1/me"),
      {
        path: "/me",
        baseUrl: "http://127.0.0.1:9/api/v1",
        accessToken: "access-token",
        timeoutMs: 1_000,
      },
    );
    expect(response.status).toBe(503);
    expect((await response.json()).error.code).toBe("SERVICE_UNAVAILABLE");
  });
});
