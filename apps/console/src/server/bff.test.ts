import { setTimeout as delay } from "node:timers/promises";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "vitest";
import { Bff } from "./bff.ts";
import { SessionCipher } from "./crypto.ts";
import { LOGIN_COOKIE, SESSION_COOKIE } from "./http.ts";
import {
  type Identity,
  type IdentityProvider,
  ProviderUnavailable,
  RefreshRejected,
  type TokenSet,
} from "./oidc.ts";
import { type Session, SessionStore } from "./sessions.ts";
import {
  cookieValue,
  MemoryStore,
  setCookies,
  startUpstream,
} from "./testing.ts";

const CONSOLE = "http://localhost:3000";
const SECRET = "s".repeat(32);
const ID = "0193d5f0-1111-7abc-8def-0123456789ab";
const VALID_INVITATION = "v".repeat(43);
const UNAVAILABLE_INVITATION = "u".repeat(43);

/** Behaves like Keycloak where it matters: refresh tokens rotate, and reusing an old one fails. */
class FakeProvider implements IdentityProvider {
  down = false;
  refreshDelayMs = 50;
  refreshes = 0;
  revoked: string[] = [];
  /** The nonce the next ID token will carry; normally the one requested. */
  idTokenNonce: string | undefined;
  lastRequest:
    | { state: string; nonce: string; codeChallenge: string }
    | undefined;
  #issued = 0;
  #currentRefreshToken = "";

  async authorizationUrl(request: {
    state: string;
    nonce: string;
    codeChallenge: string;
  }) {
    if (this.down) throw new ProviderUnavailable("down");
    this.lastRequest = request;
    this.idTokenNonce = request.nonce;
    return new URL(`https://idp.test/auth?state=${request.state}`);
  }

  async exchangeCode(
    url: URL,
    checks: { state: string; nonce: string; codeVerifier: string },
  ): Promise<{ tokens: TokenSet; identity: Identity }> {
    if (this.down) throw new ProviderUnavailable("down");
    if (url.searchParams.get("state") !== checks.state)
      throw new Error("state mismatch");
    if (url.searchParams.get("code") !== "good-code")
      throw new Error("invalid code");
    if (this.idTokenNonce !== checks.nonce) throw new Error("nonce mismatch");
    return {
      tokens: this.#issue(),
      identity: {
        subject: "user-1",
        name: "Alice",
        email: "alice@example.test",
      },
    };
  }

  async refresh(refreshToken: string): Promise<TokenSet> {
    this.refreshes += 1;
    await delay(this.refreshDelayMs);
    if (this.down) throw new ProviderUnavailable("down");
    if (refreshToken !== this.#currentRefreshToken) {
      // Keycloak ends the whole session when an old refresh token is reused.
      this.#currentRefreshToken = "revoked";
      throw new RefreshRejected("invalid_grant");
    }
    return this.#issue();
  }

  async revoke(refreshToken: string) {
    if (this.down) throw new ProviderUnavailable("down");
    this.revoked.push(refreshToken);
  }

  async endSessionUrl(idToken: string, postLogoutRedirectUri: string) {
    if (this.down) throw new ProviderUnavailable("down");
    return new URL(
      `https://idp.test/logout?id_token_hint=${idToken}&post_logout_redirect_uri=${encodeURIComponent(postLogoutRedirectUri)}`,
    );
  }

  #issue(): TokenSet {
    this.#issued += 1;
    this.#currentRefreshToken = `refresh-${this.#issued}`;
    return {
      accessToken: `access-${this.#issued}`,
      refreshToken: this.#currentRefreshToken,
      idToken: `id-${this.#issued}`,
      accessTokenExpiresAt: Date.now() + 300_000,
    };
  }
}

let upstream: Awaited<ReturnType<typeof startUpstream>>;
beforeAll(async () => {
  upstream = await startUpstream((request) => {
    if (request.url === "/api/v1/invitations/accept") {
      const { token } = JSON.parse(request.body) as { token: string };
      if (token === VALID_INVITATION) return { body: { id: ID } };
      if (token === UNAVAILABLE_INVITATION) return { status: 503 };
      return { status: 400, body: { error: { code: "INVITATION_INVALID" } } };
    }
    return { body: { authorization: request.headers.authorization } };
  });
});
afterAll(() => upstream.close());

let kv: MemoryStore;
let provider: FakeProvider;
let sessions: SessionStore;
let bff: Bff;
let events: string[];
beforeEach(() => {
  kv = new MemoryStore();
  provider = new FakeProvider();
  sessions = new SessionStore(kv, new SessionCipher(SECRET), {
    prefix: "test:",
    idleMinutes: 30,
    absoluteHours: 10,
  });
  events = [];
  bff = new Bff(
    sessions,
    provider,
    {
      consoleUrl: CONSOLE,
      redirectUri: `${CONSOLE}/auth/callback`,
      apiBaseUrl: upstream.baseUrl,
      timeoutMs: 2_000,
    },
    (event) => events.push(event),
  );
});

function request(
  path: string,
  options: {
    method?: string;
    cookies?: Record<string, string>;
    headers?: Record<string, string>;
    body?: string;
  } = {},
) {
  const cookie = Object.entries(options.cookies ?? {})
    .map(([name, value]) => `${name}=${value}`)
    .join("; ");
  return new Request(`${CONSOLE}${path}`, {
    method: options.method ?? "GET",
    headers: { ...(cookie && { cookie }), ...options.headers },
    ...(options.body !== undefined && { body: options.body }),
  });
}

/** Starts sign-in and returns what the browser would carry back from the identity provider. */
async function startLogin(returnTo = "/") {
  const response = await bff.login(
    request(`/auth/login?returnTo=${encodeURIComponent(returnTo)}`),
  );
  expect(response.status).toBe(302);
  return {
    response,
    state: provider.lastRequest?.state ?? "",
    loginCookie: cookieValue(setCookies(response).get(LOGIN_COOKIE)),
  };
}

const callback = (
  state: string,
  loginCookie?: string,
  extra: Record<string, string> = {},
) =>
  bff.callback(
    request(`/auth/callback?state=${state}&code=good-code`, {
      cookies: {
        ...(loginCookie && { [LOGIN_COOKIE]: loginCookie }),
        ...extra,
      },
    }),
  );

async function signIn(returnTo = "/") {
  const { state, loginCookie } = await startLogin(returnTo);
  const response = await callback(state, loginCookie);
  expect(response.status).toBe(200);
  const sessionId = cookieValue(setCookies(response).get(SESSION_COOKIE));
  const csrfToken = (
    await bff
      .session(
        request("/auth/session", { cookies: { [SESSION_COOKIE]: sessionId } }),
      )
      .then((r) => r.json())
  ).csrfToken as string;
  return { sessionId, csrfToken, response };
}

/** Changes a stored session directly, as time passing or an attacker would. */
async function editSession(sessionId: string, change: Partial<Session>) {
  const key = sessions.sessionKey(sessionId);
  const cipher = new SessionCipher(SECRET);
  const entry = kv.entries.get(key);
  if (!entry) throw new Error("no session");
  const session = JSON.parse(cipher.decrypt(entry.value, key)) as Session;
  entry.value = cipher.encrypt(JSON.stringify({ ...session, ...change }), key);
}

const apiCall = (sessionId: string, path = "/api/v1/me") =>
  bff.proxy(request(path, { cookies: { [SESSION_COOKIE]: sessionId } }));

const change = (sessionId: string, headers: Record<string, string>) =>
  bff.proxy(
    request("/api/v1/organizations", {
      method: "POST",
      cookies: { [SESSION_COOKIE]: sessionId },
      headers: {
        "content-type": "application/json",
        "idempotency-key": "k",
        ...headers,
      },
      body: "{}",
    }),
  );

describe("sign-in", () => {
  test("redirects to the provider with PKCE, and ties the attempt to this browser", async () => {
    const { response, loginCookie } = await startLogin();
    expect(response.headers.get("location")).toMatch(
      /^https:\/\/idp\.test\/auth\?state=/,
    );
    expect(provider.lastRequest?.codeChallenge).toMatch(/^[\w-]{43}$/);
    expect(loginCookie).toMatch(/^[\w-]{43}$/);
    expect(setCookies(response).get(LOGIN_COOKIE)).toContain("SameSite=Lax");
  });

  test("creates a session, clears the login cookie and opens the requested page", async () => {
    const { sessionId, response } = await signIn("/organizations?x=1");
    const cookies = setCookies(response);
    expect(cookies.get(SESSION_COOKIE)).toContain("SameSite=Strict");
    expect(cookies.get(LOGIN_COOKIE)).toContain("Max-Age=0");
    expect(await response.text()).toContain(
      'content="0;url=/organizations?x=1"',
    );
    // Redis holds a hash of the ID and an encrypted value, never a usable cookie or token.
    const [key, entry] =
      [...kv.entries].find(([name]) => name.includes("session:")) ?? [];
    expect(key).not.toContain(sessionId);
    expect(entry?.value).not.toContain("access-1");
  });

  test("an external destination is replaced by /", async () => {
    const { response } = await signIn("https://evil.example/");
    expect(await response.text()).toContain('content="0;url=/"');
  });

  test("a missing, unknown or reused state is refused", async () => {
    const attempt = await startLogin();
    for (const response of [
      await bff.callback(
        request(`/auth/callback?code=good-code`, {
          cookies: { [LOGIN_COOKIE]: attempt.loginCookie },
        }),
      ),
      await callback("unknown-state", attempt.loginCookie),
      await callback(attempt.state), // no login cookie
    ])
      expect(response.status).toBe(400);

    expect((await callback(attempt.state, attempt.loginCookie)).status).toBe(
      200,
    );
    expect((await callback(attempt.state, attempt.loginCookie)).status).toBe(
      400,
    );
  });

  test("a state used in another browser is refused, and is then used up", async () => {
    // The victim's sign-in is the provider's latest, so only the browser check can refuse it.
    const victim = await startLogin();
    const attackerCookie = "a".repeat(43);
    const stolen = await callback(victim.state, attackerCookie);
    expect(stolen.status).toBe(400);
    expect(setCookies(stolen).has(SESSION_COOKIE)).toBe(false);
    expect((await callback(victim.state, victim.loginCookie)).status).toBe(400);
  });

  test("an ID token with the wrong nonce is refused", async () => {
    const { state, loginCookie } = await startLogin();
    provider.idTokenNonce = "another-nonce";
    expect((await callback(state, loginCookie)).status).toBe(400);
    expect(events).toContain("sign_in_refused");
  });

  test("a new session ID at every sign-in, and the old session stops working", async () => {
    const before = await signIn();
    const { state, loginCookie } = await startLogin();
    const response = await callback(state, loginCookie, {
      [SESSION_COOKIE]: before.sessionId,
    });
    const after = cookieValue(setCookies(response).get(SESSION_COOKIE));
    expect(after).not.toBe(before.sessionId);
    expect((await apiCall(before.sessionId)).status).toBe(401);
    expect((await apiCall(after)).status).toBe(200);
  });

  test("the old session also ends when the provider is on another site", async () => {
    const before = await signIn();
    // The Strict cookie is sent with /auth/login, a same-site navigation, but not on the
    // cross-site return from the provider.
    const login = await bff.login(
      request("/auth/login", {
        cookies: { [SESSION_COOKIE]: before.sessionId },
      }),
    );
    const loginCookie = cookieValue(setCookies(login).get(LOGIN_COOKIE));
    const response = await callback(
      provider.lastRequest?.state ?? "",
      loginCookie,
    );
    expect(response.status).toBe(200);
    expect((await apiCall(before.sessionId)).status).toBe(401);
    // The login record names the old session only by its hash.
    expect(JSON.stringify([...kv.entries])).not.toContain(before.sessionId);
  });
});

describe("session", () => {
  test("reports the user and the CSRF token, never a token", async () => {
    const { sessionId } = await signIn();
    const response = await bff.session(
      request("/auth/session", { cookies: { [SESSION_COOKIE]: sessionId } }),
    );
    const body = await response.json();
    expect(body).toEqual({
      signedIn: true,
      user: { name: "Alice", email: "alice@example.test" },
      csrfToken: expect.stringMatching(/^[\w-]{43}$/),
    });
    expect(JSON.stringify(body)).not.toMatch(/access-|refresh-|id-\d/);
    expect(response.headers.get("cache-control")).toBe("no-store");
  });

  test("a tampered, expired or unknown session signs the browser out", async () => {
    const tampered = await signIn();
    const key = sessions.sessionKey(tampered.sessionId);
    const entry = kv.entries.get(key);
    if (entry) entry.value = `${entry.value.slice(0, -4)}AAAA`;

    const absolute = await signIn();
    await editSession(absolute.sessionId, {
      createdAt: Date.now() - 10 * 3_600_000,
    });

    const idle = await signIn();
    const idleEntry = kv.entries.get(sessions.sessionKey(idle.sessionId));
    if (idleEntry) idleEntry.expiresAt = Date.now() - 1;

    for (const sessionId of [
      tampered.sessionId,
      absolute.sessionId,
      idle.sessionId,
      "unknown",
    ]) {
      const response = await bff.session(
        request("/auth/session", { cookies: { [SESSION_COOKIE]: sessionId } }),
      );
      expect(await response.json()).toEqual({ signedIn: false });
      expect(setCookies(response).get(SESSION_COOKIE)).toContain("Max-Age=0");
      expect((await apiCall(sessionId)).status).toBe(401);
    }
    expect(kv.entries.has(key)).toBe(false);
  });

  test("use extends the idle limit, up to the absolute limit", async () => {
    const { sessionId } = await signIn();
    const entry = kv.entries.get(sessions.sessionKey(sessionId));
    if (!entry) throw new Error("no session");
    entry.expiresAt = Date.now() + 1_000;
    await apiCall(sessionId);
    expect(entry.expiresAt - Date.now()).toBeGreaterThan(29 * 60_000);

    await editSession(sessionId, {
      createdAt: Date.now() - 10 * 3_600_000 + 60_000,
    });
    await apiCall(sessionId);
    expect(entry.expiresAt - Date.now()).toBeLessThanOrEqual(60_000);
  });
});

describe("cross-site request forgery", () => {
  test("a change needs the exact Origin and the session's CSRF token", async () => {
    const { sessionId, csrfToken } = await signIn();
    for (const headers of [
      { "x-csrf-token": csrfToken },
      { origin: "http://localhost:8081", "x-csrf-token": csrfToken },
      { origin: "http://localhost:3001", "x-csrf-token": csrfToken },
      { origin: "http://127.0.0.1:3000", "x-csrf-token": csrfToken },
      { origin: "null", "x-csrf-token": csrfToken },
      { origin: CONSOLE },
      { origin: CONSOLE, "x-csrf-token": "wrong" },
      { origin: CONSOLE, "x-csrf-token": `${csrfToken}x` },
    ]) {
      const response = await change(sessionId, headers);
      expect(response.status, JSON.stringify(headers)).toBe(403);
      expect((await response.json()).error.code).toBe("CSRF_CHECK_FAILED");
    }
    const before = upstream.requests.length;
    expect(
      (await change(sessionId, { origin: CONSOLE, "x-csrf-token": csrfToken }))
        .status,
    ).toBe(200);
    expect(upstream.requests).toHaveLength(before + 1);
  });

  test("sign-out is protected the same way", async () => {
    const { sessionId, csrfToken } = await signIn();
    const logout = (headers: Record<string, string>) =>
      bff.logout(
        request("/auth/logout", {
          method: "POST",
          cookies: { [SESSION_COOKIE]: sessionId },
          headers,
        }),
      );
    expect((await logout({ "x-csrf-token": csrfToken })).status).toBe(403);
    expect(
      (
        await logout({
          origin: "http://localhost:8081",
          "x-csrf-token": csrfToken,
        })
      ).status,
    ).toBe(403);
    expect(
      (await logout({ origin: CONSOLE, "x-csrf-token": "wrong" })).status,
    ).toBe(403);
    expect((await apiCall(sessionId)).status).toBe(200);
  });

  test("reads need no token, and nothing else is passed on", async () => {
    const { sessionId } = await signIn();
    expect((await apiCall(sessionId)).status).toBe(200);
    expect((await apiCall(sessionId, "/api/v1/health/live")).status).toBe(404);
    expect(
      (await apiCall(sessionId, `/api/v1/organizations/${ID}/unknown`)).status,
    ).toBe(404);
    expect((await bff.proxy(request("/api/v1/me"))).status).toBe(401);
  });
});

describe("refresh", () => {
  test("parallel requests with an expired token refresh exactly once", async () => {
    const { sessionId } = await signIn();
    await editSession(sessionId, { accessTokenExpiresAt: Date.now() - 1 });
    const responses = await Promise.all(
      Array.from({ length: 10 }, () => apiCall(sessionId)),
    );
    expect(responses.map((response) => response.status)).toEqual(
      Array(10).fill(200),
    );
    expect(provider.refreshes).toBe(1);
    const used = await Promise.all(
      responses.map((response) => response.json()),
    );
    expect(new Set(used.map((body) => body.authorization))).toEqual(
      new Set(["Bearer access-2"]),
    );
    // The rotated refresh token was saved: the next refresh works.
    await editSession(sessionId, { accessTokenExpiresAt: Date.now() - 1 });
    expect((await apiCall(sessionId)).status).toBe(200);
    expect(provider.refreshes).toBe(2);
  });

  test("a rejected refresh ends the session", async () => {
    const { sessionId } = await signIn();
    await editSession(sessionId, {
      accessTokenExpiresAt: Date.now() - 1,
      refreshToken: "stale",
    });
    const response = await apiCall(sessionId);
    expect(response.status).toBe(401);
    expect(setCookies(response).get(SESSION_COOKIE)).toContain("Max-Age=0");
    expect(kv.entries.has(sessions.sessionKey(sessionId))).toBe(false);
  });

  test("while the provider is down, a token keeps working until it expires", async () => {
    const { sessionId } = await signIn();
    provider.down = true;
    await editSession(sessionId, { accessTokenExpiresAt: Date.now() + 10_000 });
    expect((await apiCall(sessionId)).status).toBe(200);
    await editSession(sessionId, { accessTokenExpiresAt: Date.now() - 1 });
    expect((await apiCall(sessionId)).status).toBe(503);
    // The session survives the outage.
    provider.down = false;
    expect((await apiCall(sessionId)).status).toBe(200);
  });

  test("a request waiting for another's refresh gives up with 503 instead of refreshing itself", async () => {
    const { sessionId } = await signIn();
    await editSession(sessionId, { accessTokenExpiresAt: Date.now() - 1 });
    // Another request holds the lock and never finishes.
    expect(await sessions.lockRefresh(sessionId)).not.toBeNull();
    const response = await apiCall(sessionId);
    expect(response.status).toBe(503);
    expect(provider.refreshes).toBe(0);
  });

  test("a refresh that outlives its lock cannot overwrite the session", async () => {
    sessions = new SessionStore(kv, new SessionCipher(SECRET), {
      prefix: "test:",
      idleMinutes: 30,
      absoluteHours: 10,
      refreshLockMs: 50,
    });
    bff = new Bff(
      sessions,
      provider,
      {
        consoleUrl: CONSOLE,
        redirectUri: `${CONSOLE}/auth/callback`,
        apiBaseUrl: upstream.baseUrl,
        timeoutMs: 2_000,
      },
      (event) => events.push(event),
    );
    const { sessionId } = await signIn();
    await editSession(sessionId, { accessTokenExpiresAt: Date.now() - 1 });
    const before = await kv.get(sessions.sessionKey(sessionId));
    provider.refreshDelayMs = 200;
    const call = apiCall(sessionId);
    await delay(100);
    // The slow refresh's lock has expired, and another request now holds it.
    expect(await sessions.lockRefresh(sessionId)).not.toBeNull();
    expect((await call).status).toBe(503);
    expect(await kv.get(sessions.sessionKey(sessionId))).toBe(before);
    expect(events).toContain("refresh_lock_lost");
  });

  test("a sign-out during a refresh is not undone when the refresh finishes", async () => {
    const { sessionId, csrfToken } = await signIn();
    await editSession(sessionId, { accessTokenExpiresAt: Date.now() - 1 });
    provider.refreshDelayMs = 200;
    const call = apiCall(sessionId);
    await delay(50);
    await bff.logout(
      request("/auth/logout", {
        method: "POST",
        cookies: { [SESSION_COOKIE]: sessionId },
        headers: { origin: CONSOLE, "x-csrf-token": csrfToken },
      }),
    );
    expect((await call).status).toBe(401);
    expect(kv.entries.has(sessions.sessionKey(sessionId))).toBe(false);
  });
});

describe("sign-out", () => {
  test("ends the session, revokes the refresh token and returns the provider's sign-out page", async () => {
    const { sessionId, csrfToken } = await signIn();
    const response = await bff.logout(
      request("/auth/logout", {
        method: "POST",
        cookies: { [SESSION_COOKIE]: sessionId },
        headers: { origin: CONSOLE, "x-csrf-token": csrfToken },
      }),
    );
    expect(response.status).toBe(200);
    expect((await response.json()).redirectTo).toMatch(
      /^https:\/\/idp\.test\/logout\?id_token_hint=id-1&/,
    );
    expect(setCookies(response).get(SESSION_COOKIE)).toContain("Max-Age=0");
    expect(provider.revoked).toEqual(["refresh-1"]);
    expect((await apiCall(sessionId)).status).toBe(401);
  });

  test("a provider failure does not restore the session", async () => {
    const { sessionId, csrfToken } = await signIn();
    provider.down = true;
    const response = await bff.logout(
      request("/auth/logout", {
        method: "POST",
        cookies: { [SESSION_COOKIE]: sessionId },
        headers: { origin: CONSOLE, "x-csrf-token": csrfToken },
      }),
    );
    expect(await response.json()).toEqual({ redirectTo: `${CONSOLE}/` });
    expect((await apiCall(sessionId)).status).toBe(401);
  });
});

describe("when Redis is unavailable", () => {
  test("no request is treated as signed in", async () => {
    const { sessionId, csrfToken } = await signIn();
    kv.down = true;
    expect((await apiCall(sessionId)).status).toBe(503);
    expect(
      (
        await bff.session(
          request("/auth/session", {
            cookies: { [SESSION_COOKIE]: sessionId },
          }),
        )
      ).status,
    ).toBe(503);
    expect((await bff.login(request("/auth/login"))).status).toBe(503);
    expect(
      (await change(sessionId, { origin: CONSOLE, "x-csrf-token": csrfToken }))
        .status,
    ).toBe(503);
  });

  test("sign-out clears the cookie and says it may be incomplete", async () => {
    const { sessionId, csrfToken } = await signIn();
    kv.down = true;
    const response = await bff.logout(
      request("/auth/logout", {
        method: "POST",
        cookies: { [SESSION_COOKIE]: sessionId },
        headers: { origin: CONSOLE, "x-csrf-token": csrfToken },
      }),
    );
    expect(response.status).toBe(503);
    expect((await response.json()).error.code).toBe("SIGN_OUT_INCOMPLETE");
    expect(setCookies(response).get(SESSION_COOKIE)).toContain("Max-Age=0");
  });
});

describe("invitation links", () => {
  const post = (body: string, headers: Record<string, string> = {}) =>
    bff.invitation(
      request("/auth/invitation", {
        method: "POST",
        headers: {
          origin: CONSOLE,
          "content-type": "application/x-www-form-urlencoded",
          ...headers,
        },
        body,
      }),
    );

  /** Posts the token, then returns from the provider as the browser would. */
  async function signInWithInvitation(token: string) {
    const started = await post(`token=${token}`);
    // A page that continues to the provider, not a redirect (see bff.invitation).
    expect(started.status).toBe(200);
    expect(started.headers.get("location")).toBeNull();
    const continuation = await started.text();
    expect(continuation).toContain(
      'content="0;url=https://idp.test/auth?state=',
    );
    expect(continuation).not.toContain(token);
    const loginCookie = cookieValue(setCookies(started).get(LOGIN_COOKIE));
    // Redis holds the token only encrypted.
    expect(JSON.stringify([...kv.entries])).not.toContain(token);
    const finished = await callback(
      provider.lastRequest?.state ?? "",
      loginCookie,
    );
    expect(finished.status).toBe(200);
    const html = await finished.text();
    expect(html).not.toContain(token);
    return /url=([^"]+)"/.exec(html)?.[1];
  }

  test("is kept encrypted through sign-in, then accepted with the new session's token", async () => {
    const before = upstream.requests.length;
    expect(await signInWithInvitation(VALID_INVITATION)).toBe(
      `/organizations/${ID}?joined=1`,
    );
    const accepted = upstream.requests.slice(before);
    expect(accepted).toHaveLength(1);
    expect(accepted[0]?.method).toBe("POST");
    expect(accepted[0]?.headers.authorization).toBe("Bearer access-1");
    expect(JSON.parse(accepted[0]?.body ?? "{}")).toEqual({
      token: VALID_INVITATION,
    });
    expect(events).toContain("invitation_accepted");
  });

  test("a refused invitation leads to its outcome page, signed in, without the token", async () => {
    expect(await signInWithInvitation("x".repeat(43))).toBe(
      "/invitations/accept?outcome=invalid",
    );
    expect(await signInWithInvitation(UNAVAILABLE_INVITATION)).toBe(
      "/invitations/accept?outcome=unavailable",
    );
  });

  test.each([
    ["no Origin", { origin: "" }],
    ["another localhost port", { origin: "http://localhost:3001" }],
    // What browsers send with a form post under Referrer-Policy: no-referrer.
    ["Origin: null", { origin: "null" }],
  ])("is refused with %s, and starts no sign-in", async (_, headers) => {
    const response = await post(`token=${VALID_INVITATION}`, headers);
    expect(response.status).toBe(403);
    expect(kv.entries.size).toBe(0);
  });

  test.each([
    ["a short token", "token=abc", {}],
    ["no token", "other=1", {}],
    [
      "JSON instead of a form",
      JSON.stringify({ token: VALID_INVITATION }),
      { "content-type": "application/json" },
    ],
    [
      "a well-formed body sent as text/plain",
      `token=${VALID_INVITATION}`,
      { "content-type": "text/plain" },
    ],
    [
      "an oversized form",
      `token=${VALID_INVITATION}&pad=${"p".repeat(2_000)}`,
      {},
    ],
  ])("is refused with %s", async (_, body, headers) => {
    const response = await post(body, headers);
    expect(response.status).toBe(400);
    expect(kv.entries.size).toBe(0);
  });

  test("a form with a charset parameter is read", async () => {
    const response = await post(`token=${VALID_INVITATION}`, {
      "content-type": "application/x-www-form-urlencoded; charset=UTF-8",
    });
    expect(response.status).toBe(200);
  });

  test("an ordinary sign-in accepts no invitation", async () => {
    const before = upstream.requests.length;
    await signIn();
    expect(
      upstream.requests
        .slice(before)
        .some((item) => item.url.includes("invitations")),
    ).toBe(false);
  });
});
