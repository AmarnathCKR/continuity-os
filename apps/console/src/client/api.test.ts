import { afterEach, describe, expect, test, vi } from "vitest";
import { ApiError, callApi } from "./api.ts";

const ORG = "0193d5f0-1111-7abc-8def-0123456789ab";

function stubFetch(response: Response | Error) {
  const fetch = vi.fn(async (_url: string, _init: RequestInit) => {
    if (response instanceof Error) throw response;
    return response;
  });
  vi.stubGlobal("fetch", fetch);
  return fetch;
}
afterEach(() => vi.unstubAllGlobals());

describe("API calls", () => {
  test("reads go to this origin with no token, CSRF token or body", async () => {
    const fetch = stubFetch(Response.json({ items: [], nextCursor: null }));
    const result = await callApi("listProjects", {
      path: { organizationId: ORG },
      query: { limit: 50 },
    });
    expect(result).toEqual({ items: [], nextCursor: null });
    const [url, init] = fetch.mock.calls[0] ?? [];
    expect(url).toBe(`/api/v1/organizations/${ORG}/projects?limit=50`);
    expect(init?.method).toBe("GET");
    expect(init?.body).toBeUndefined();
    expect(init?.headers).toEqual({ accept: "application/json" });
  });

  test("changes carry the CSRF token, the idempotency key and a JSON body", async () => {
    const fetch = stubFetch(Response.json({ id: "p" }, { status: 201 }));
    await callApi("createProject", {
      path: { organizationId: ORG },
      body: { name: "Shop", slug: "shop" },
      csrfToken: "csrf-1",
      idempotencyKey: "key-1",
    });
    const [, init] = fetch.mock.calls[0] ?? [];
    expect(init?.method).toBe("POST");
    expect(init?.headers).toEqual({
      accept: "application/json",
      "content-type": "application/json",
      "x-csrf-token": "csrf-1",
      "idempotency-key": "key-1",
    });
    expect(init?.body).toBe('{"name":"Shop","slug":"shop"}');
  });

  test("an error response becomes an ApiError with the server's code and details", async () => {
    stubFetch(
      Response.json(
        {
          error: {
            code: "VALIDATION_FAILED",
            message: "Invalid request.",
            requestId: "r-1",
            details: [{ path: "slug", code: "invalid_format" }],
          },
        },
        { status: 400 },
      ),
    );
    const error = await callApi("getCurrentUser", {}).catch((e) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({
      status: 400,
      code: "VALIDATION_FAILED",
      message: "Invalid request.",
      requestId: "r-1",
      details: [{ path: "slug", code: "invalid_format" }],
    });
  });

  test.each([
    [401, "UNAUTHENTICATED", { signedOut: true, forbidden: false }],
    [403, "FORBIDDEN", { signedOut: false, forbidden: true }],
    // A failed CSRF check is a fault of the page, not a missing permission.
    [403, "CSRF_CHECK_FAILED", { signedOut: false, forbidden: false }],
    [404, "NOT_FOUND", { notFound: true }],
  ])("%i %s is classified", async (status, code, expected) => {
    stubFetch(Response.json({ error: { code, message: "m" } }, { status }));
    const error = await callApi("getCurrentUser", {}).catch((e) => e);
    expect(error).toMatchObject(expected);
  });

  test("a response that is not the error envelope still becomes an ApiError", async () => {
    stubFetch(new Response("<html>Bad gateway</html>", { status: 502 }));
    const error = await callApi("getCurrentUser", {}).catch((e) => e);
    expect(error).toMatchObject({ status: 502, code: "UNKNOWN_ERROR" });
  });

  test("a change without a CSRF token or idempotency key does not compile", () => {
    // Never run: these calls exist for the type checker, which `make check` runs.
    const typeChecks = () => {
      // @ts-expect-error A change needs the CSRF token, even without a body.
      void callApi("revokeInvitation", {
        path: { organizationId: ORG, invitationId: ORG },
      });
      void callApi("createProject", {
        path: { organizationId: ORG },
        body: { name: "n", slug: "s" },
        csrfToken: "t",
        // @ts-expect-error Creations must send an idempotency key.
        idempotencyKey: undefined,
      });
      // @ts-expect-error Unknown query parameters are refused.
      void callApi("getCurrentUser", { query: { anything: undefined } });
    };
    expect(typeChecks).toBeTypeOf("function");
  });

  test("a change without a body still carries the CSRF token", async () => {
    const fetch = stubFetch(Response.json({ id: "i" }));
    await callApi("revokeInvitation", {
      path: { organizationId: ORG, invitationId: ORG },
      csrfToken: "csrf-2",
    });
    const [, init] = fetch.mock.calls[0] ?? [];
    expect(init?.headers).toEqual({
      accept: "application/json",
      "x-csrf-token": "csrf-2",
    });
    expect(init?.body).toBeUndefined();
  });

  test("a network failure is status 0, but a cancellation stays a cancellation", async () => {
    stubFetch(new TypeError("fetch failed"));
    expect(await callApi("getCurrentUser", {}).catch((e) => e)).toMatchObject({
      status: 0,
      code: "NETWORK_ERROR",
    });

    const controller = new AbortController();
    controller.abort();
    stubFetch(new DOMException("aborted", "AbortError"));
    const error = await callApi("getCurrentUser", {
      signal: controller.signal,
    }).catch((e) => e);
    expect(error).not.toBeInstanceOf(ApiError);
    expect(error.name).toBe("AbortError");
  });
});
