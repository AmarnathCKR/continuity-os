import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { readRootEnv } from "../../../scripts/root-env.ts";
import { Bff } from "../src/server/bff.ts";
import { CONFIG_KEYS, loadConfig } from "../src/server/config.ts";
import { SessionCipher } from "../src/server/crypto.ts";
import { LOGIN_COOKIE, SESSION_COOKIE } from "../src/server/http.ts";
import {
  type IdentityProvider,
  OpenIdProvider,
  RefreshRejected,
} from "../src/server/oidc.ts";
import { connectRedis } from "../src/server/redis.ts";
import { type Session, SessionStore } from "../src/server/sessions.ts";
import {
  cookieValue,
  setCookies,
  startUpstream,
} from "../src/server/testing.ts";

/**
 * The console server against the local Keycloak and Redis (ADR-0005, validation plan). Needs
 * `make infra-up keycloak-bootstrap`. Every run uses its own Redis key prefix.
 */
const env = readRootEnv([...CONFIG_KEYS, "DEV_USER_PASSWORD"]);
const config = loadConfig({ ...env, APP_ENV: "test" });
const CONSOLE = new URL(config.CONSOLE_URL).origin;
const prefix = `${config.REDIS_KEY_PREFIX}test-${randomBytes(4).toString("hex")}:`;

let upstream: Awaited<ReturnType<typeof startUpstream>>;
let redis: ReturnType<typeof connectRedis>;
let cipher: SessionCipher;
let sessions: SessionStore;
let keycloak: OpenIdProvider;
let refreshes = 0;
let bff: Bff;

/** Counts refreshes, so that tests can see how many reached Keycloak. */
const counting = (provider: IdentityProvider): IdentityProvider => ({
  authorizationUrl: (request) => provider.authorizationUrl(request),
  exchangeCode: (url, checks) => provider.exchangeCode(url, checks),
  refresh: (token) => {
    refreshes += 1;
    return provider.refresh(token);
  },
  revoke: (token) => provider.revoke(token),
  endSessionUrl: (idToken, uri) => provider.endSessionUrl(idToken, uri),
});

beforeAll(async () => {
  upstream = await startUpstream((request) => ({
    body: { authorization: request.headers.authorization },
  }));
  redis = connectRedis(config.REDIS_URL, () => {});
  cipher = new SessionCipher(config.SESSION_ENCRYPTION_KEY);
  sessions = new SessionStore(redis.store, cipher, {
    prefix,
    idleMinutes: config.SESSION_IDLE_MINUTES,
    absoluteHours: config.SESSION_ABSOLUTE_HOURS,
  });
  keycloak = new OpenIdProvider({
    issuer: config.OIDC_ISSUER_URL,
    clientId: config.OIDC_CLIENT_ID,
    clientSecret: config.OIDC_CLIENT_SECRET,
    redirectUri: config.OIDC_REDIRECT_URI,
    timeoutMs: config.REQUEST_TIMEOUT_MS,
  });
  bff = new Bff(sessions, counting(keycloak), {
    consoleUrl: config.CONSOLE_URL,
    redirectUri: config.OIDC_REDIRECT_URI,
    apiBaseUrl: upstream.baseUrl,
    timeoutMs: config.REQUEST_TIMEOUT_MS,
  });
});
afterAll(async () => {
  await upstream?.close();
  await redis?.close();
});

const request = (
  path: string,
  cookies: Record<string, string> = {},
  init: RequestInit = {},
) =>
  new Request(new URL(path, CONSOLE), {
    ...init,
    headers: {
      cookie: Object.entries(cookies)
        .map(([name, value]) => `${name}=${value}`)
        .join("; "),
      ...init.headers,
    },
  });

/** Starts sign-in at the console and signs in on Keycloak's own form, as a browser would. */
async function signInAtKeycloak(username: string) {
  const start = await bff.login(request("/auth/login?returnTo=%2Fhome"));
  const loginCookie = cookieValue(setCookies(start).get(LOGIN_COOKIE));
  const form = await fetch(start.headers.get("location") ?? "");
  const action = /<form[^>]*\baction="([^"]+)"/.exec(await form.text())?.[1];
  if (!action)
    throw new Error(
      "Keycloak showed no sign-in form. Run `make keycloak-bootstrap`.",
    );
  const submitted = await fetch(action.replaceAll("&amp;", "&"), {
    method: "POST",
    redirect: "manual",
    headers: {
      cookie: form.headers
        .getSetCookie()
        .map((value) => value.split(";")[0])
        .join("; "),
    },
    body: new URLSearchParams({
      username,
      password: env.DEV_USER_PASSWORD ?? "",
    }),
  });
  const callbackUrl = new URL(submitted.headers.get("location") ?? "");
  return { callbackUrl, loginCookie };
}

async function signIn(username: string) {
  const { callbackUrl, loginCookie } = await signInAtKeycloak(username);
  const response = await bff.callback(
    request(`${callbackUrl.pathname}${callbackUrl.search}`, {
      [LOGIN_COOKIE]: loginCookie,
    }),
  );
  expect(response.status).toBe(200);
  return cookieValue(setCookies(response).get(SESSION_COOKIE));
}

async function storedSession(sessionId: string): Promise<Session> {
  const key = sessions.sessionKey(sessionId);
  return JSON.parse(cipher.decrypt((await redis.store.get(key)) ?? "", key));
}

async function editSession(sessionId: string, change: Partial<Session>) {
  const key = sessions.sessionKey(sessionId);
  const session = await storedSession(sessionId);
  await redis.store.set(
    key,
    cipher.encrypt(JSON.stringify({ ...session, ...change }), key),
    {
      only: "XX",
    },
  );
}

const apiCall = (sessionId: string) =>
  bff.proxy(request("/api/v1/me", { [SESSION_COOKIE]: sessionId }));

const claims = (jwt: string) =>
  JSON.parse(
    Buffer.from(jwt.split(".")[1] ?? "", "base64url").toString(),
  ) as Record<string, unknown>;

describe("sign-in with Keycloak", () => {
  test("creates a session whose access token the API accepts", async () => {
    const sessionId = await signIn("alice");
    const session = await bff.session(
      request("/auth/session", { [SESSION_COOKIE]: sessionId }),
    );
    expect(await session.json()).toMatchObject({
      signedIn: true,
      user: { email: "alice@example.test" },
    });
    const forwarded = await (await apiCall(sessionId)).json();
    const token = String(forwarded.authorization).replace("Bearer ", "");
    expect(claims(token)).toMatchObject({
      iss: config.OIDC_ISSUER_URL,
      azp: config.OIDC_CLIENT_ID,
      email: "alice@example.test",
    });
    // Redis holds neither the session ID nor the token in readable form.
    const key = sessions.sessionKey(sessionId);
    expect(key).not.toContain(sessionId);
    expect(await redis.store.get(key)).not.toContain(token.slice(0, 40));
  });

  test("an ID token whose nonce does not match is refused", async () => {
    const { callbackUrl, loginCookie } = await signInAtKeycloak("bob");
    // Change the nonce the console expects, as if the ID token had been issued for another sign-in.
    const state = callbackUrl.searchParams.get("state") ?? "";
    const { createHash } = await import("node:crypto");
    const key = `${prefix}login:${createHash("sha256").update(state).digest("base64url")}`;
    const record = JSON.parse(
      cipher.decrypt((await redis.store.get(key)) ?? "", key),
    );
    await redis.store.set(
      key,
      cipher.encrypt(JSON.stringify({ ...record, nonce: "other" }), key),
      {
        only: "XX",
      },
    );
    const response = await bff.callback(
      request(`${callbackUrl.pathname}${callbackUrl.search}`, {
        [LOGIN_COOKIE]: loginCookie,
      }),
    );
    expect(response.status).toBe(400);
    expect(setCookies(response).has(SESSION_COOKIE)).toBe(false);
  });

  test("a callback works once", async () => {
    const { callbackUrl, loginCookie } = await signInAtKeycloak("carol");
    const callback = () =>
      bff.callback(
        request(`${callbackUrl.pathname}${callbackUrl.search}`, {
          [LOGIN_COOKIE]: loginCookie,
        }),
      );
    expect((await callback()).status).toBe(200);
    expect((await callback()).status).toBe(400);
  });
});

describe("refresh with Keycloak", () => {
  test("parallel requests with an expired token refresh exactly once, and the session continues", async () => {
    const sessionId = await signIn("alice");
    const before = await storedSession(sessionId);
    await editSession(sessionId, { accessTokenExpiresAt: Date.now() - 1 });
    refreshes = 0;
    const responses = await Promise.all(
      Array.from({ length: 10 }, () => apiCall(sessionId)),
    );
    expect(responses.map((response) => response.status)).toEqual(
      Array(10).fill(200),
    );
    expect(refreshes).toBe(1);
    const after = await storedSession(sessionId);
    expect(after.refreshToken).not.toBe(before.refreshToken);
    const tokens = new Set(
      (await Promise.all(responses.map((response) => response.json()))).map(
        (body) => body.authorization,
      ),
    );
    expect(tokens).toEqual(new Set([`Bearer ${after.accessToken}`]));

    // Keycloak rotated the refresh token. A second refresh with the new one still works.
    await editSession(sessionId, { accessTokenExpiresAt: Date.now() - 1 });
    expect((await apiCall(sessionId)).status).toBe(200);
    expect(refreshes).toBe(2);
  });

  test("this is why only one request may refresh: Keycloak refuses a replaced refresh token", async () => {
    const sessionId = await signIn("bob");
    const { refreshToken } = await storedSession(sessionId);
    await keycloak.refresh(refreshToken);
    await expect(keycloak.refresh(refreshToken)).rejects.toBeInstanceOf(
      RefreshRejected,
    );
  });
});

describe("sign-out with Keycloak", () => {
  test("revokes the refresh token and returns Keycloak's sign-out page", async () => {
    const sessionId = await signIn("carol");
    const { refreshToken, csrfToken } = await storedSession(sessionId);
    const response = await bff.logout(
      request(
        "/auth/logout",
        { [SESSION_COOKIE]: sessionId },
        {
          method: "POST",
          headers: { origin: CONSOLE, "x-csrf-token": csrfToken },
        },
      ),
    );
    const { redirectTo } = await response.json();
    expect(redirectTo).toMatch(
      new RegExp(
        `^${config.OIDC_ISSUER_URL}/protocol/openid-connect/logout\\?`,
      ),
    );
    expect(
      new URL(redirectTo).searchParams.get("post_logout_redirect_uri"),
    ).toBe(`${CONSOLE}/`);
    await expect(keycloak.refresh(refreshToken)).rejects.toBeInstanceOf(
      RefreshRejected,
    );
    expect((await apiCall(sessionId)).status).toBe(401);
  });
});

describe("outages", () => {
  test("with Redis unreachable, no request is treated as signed in", async () => {
    const down = connectRedis("redis://127.0.0.1:1", () => {});
    try {
      const unavailable = new Bff(
        new SessionStore(down.store, cipher, {
          prefix,
          idleMinutes: 30,
          absoluteHours: 10,
        }),
        keycloak,
        {
          consoleUrl: config.CONSOLE_URL,
          redirectUri: config.OIDC_REDIRECT_URI,
          apiBaseUrl: upstream.baseUrl,
          timeoutMs: 2_000,
        },
      );
      const cookies = { [SESSION_COOKIE]: "a".repeat(43) };
      expect(
        (await unavailable.session(request("/auth/session", cookies))).status,
      ).toBe(503);
      expect(
        (await unavailable.proxy(request("/api/v1/me", cookies))).status,
      ).toBe(503);
      expect((await unavailable.login(request("/auth/login"))).status).toBe(
        503,
      );
    } finally {
      await down.close();
    }
  });

  test("with Keycloak unreachable, sign-in is unavailable rather than skipped", async () => {
    const unreachable = new Bff(
      sessions,
      new OpenIdProvider({
        issuer: "http://127.0.0.1:1/realms/continuityos",
        clientId: config.OIDC_CLIENT_ID,
        clientSecret: config.OIDC_CLIENT_SECRET,
        redirectUri: config.OIDC_REDIRECT_URI,
        timeoutMs: 1_000,
      }),
      {
        consoleUrl: config.CONSOLE_URL,
        redirectUri: config.OIDC_REDIRECT_URI,
        apiBaseUrl: upstream.baseUrl,
        timeoutMs: 1_000,
      },
    );
    const response = await unreachable.login(request("/auth/login"));
    expect(response.status).toBe(503);
    expect(response.headers.get("location")).toBeNull();
  });
});
