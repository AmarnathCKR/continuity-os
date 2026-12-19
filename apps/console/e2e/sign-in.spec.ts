import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, type Page, test } from "@playwright/test";
import { readRootEnv } from "../../../scripts/root-env.ts";
import { CONFIG_KEYS, loadConfig } from "../src/server/config.ts";
import { SessionCipher } from "../src/server/crypto.ts";
import { SESSION_COOKIE } from "../src/server/http.ts";
import { connectRedis } from "../src/server/redis.ts";
import { type Session, SessionStore } from "../src/server/sessions.ts";

const env = readRootEnv([...CONFIG_KEYS, "DEV_USER_PASSWORD"]);
const config = loadConfig({ ...env, APP_ENV: "test" });
const CONSOLE = new URL(config.CONSOLE_URL).origin;

/** Reads the server's record of a session, to learn the tokens the browser must never see. */
async function serverSession(sessionId: string) {
  const redis = connectRedis(config.REDIS_URL, () => {});
  try {
    const cipher = new SessionCipher(config.SESSION_ENCRYPTION_KEY);
    const store = new SessionStore(redis.store, cipher, {
      prefix: `${config.REDIS_KEY_PREFIX}console:`,
      idleMinutes: 30,
      absoluteHours: 10,
    });
    const key = store.sessionKey(sessionId);
    const stored = await redis.store.get(key);
    return {
      key,
      session:
        stored === null
          ? null
          : (JSON.parse(cipher.decrypt(stored, key)) as Session),
    };
  } finally {
    await redis.close();
  }
}

/** Signs in on Keycloak's own form after following the console's "Sign in" link. */
async function signIn(page: Page) {
  await page.getByRole("link", { name: "Sign in" }).click();
  await page.locator("#username").fill("alice");
  await page.locator("#password").fill(env.DEV_USER_PASSWORD ?? "");
  await page.locator("#password").press("Enter");
}

test("signing in and out leaves no token in the browser", async ({
  page,
  context,
  browserName,
}) => {
  test.skip(
    browserName === "webkit",
    "WebKit refuses __Host- cookies on http://localhost; see the last test",
  );
  const urls: string[] = [];
  page.on("request", (request) => urls.push(request.url()));
  const policyViolations: string[] = [];
  page.on("console", (message) => {
    if (/content security policy/i.test(message.text()))
      policyViolations.push(message.text());
  });

  const home = await page.goto("/");
  expect(home?.headers()["content-security-policy"]).toMatch(
    /script-src 'self' 'nonce-[^']+' 'strict-dynamic'.*frame-ancestors 'none'/,
  );
  await signIn(page);
  await expect(page.getByTestId("user-name")).toHaveText("Alice Example");
  expect(page.url()).toBe(`${CONSOLE}/`);

  const cookie = (await context.cookies(CONSOLE)).find(
    (item) => item.name === SESSION_COOKIE,
  );
  expect(cookie).toMatchObject({
    httpOnly: true,
    secure: true,
    sameSite: "Strict",
    path: "/",
  });
  const { key, session } = await serverSession(cookie?.value ?? "");
  if (!session) throw new Error("The server has no session for this browser");
  const secrets = {
    accessToken: session.accessToken,
    refreshToken: session.refreshToken,
    idToken: session.idToken,
    sessionId: cookie?.value ?? "",
  };

  const browser = await page.evaluate(async () => ({
    localStorage: JSON.stringify({ ...localStorage }),
    sessionStorage: JSON.stringify({ ...sessionStorage }),
    cookies: document.cookie,
    databases: ((await indexedDB.databases?.()) ?? []).map(
      (database) => database.name,
    ),
    html: document.documentElement.outerHTML,
  }));
  const source = await (await page.request.get("/")).text();
  expect(browser.databases).toEqual([]);
  for (const [name, secret] of Object.entries(secrets)) {
    expect(secret.length, name).toBeGreaterThan(20);
    for (const [place, content] of Object.entries({
      ...browser,
      source,
      urls: urls.join("\n"),
    }))
      expect(content.includes(secret), `${name} found in ${place}`).toBe(false);
  }
  expect(policyViolations).toEqual([]);

  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page.getByRole("link", { name: "Sign in" })).toBeVisible();
  expect((await serverSession(secrets.sessionId)).session).toBeNull();
  expect(key).not.toContain(secrets.sessionId);
});

test("unknown addresses under /api and /auth get a policy that allows no scripts", async ({
  request,
  browserName,
}) => {
  test.skip(
    browserName !== "chromium",
    "Server headers; one browser is enough",
  );
  for (const path of ["/auth/unknown", "/api/v2/unknown"]) {
    const response = await request.get(`${CONSOLE}${path}`);
    expect(response.status(), path).toBe(404);
    expect(response.headers()["content-security-policy"], path).toContain(
      "default-src 'none'",
    );
  }
});

test("built browser code contains no server setting or secret", async ({
  browserName,
}) => {
  test.skip(
    browserName !== "chromium",
    "The bundles are the same for every browser",
  );
  const root = new URL("../.next/static", import.meta.url).pathname;
  const files = readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name));
  expect(files.length).toBeGreaterThan(0);
  const secrets = {
    OIDC_CLIENT_SECRET: config.OIDC_CLIENT_SECRET,
    SESSION_ENCRYPTION_KEY: config.SESSION_ENCRYPTION_KEY,
    CONTROL_API_BASE_URL: config.CONTROL_API_BASE_URL,
    REDIS_URL: config.REDIS_URL,
  };
  for (const file of files) {
    const content = readFileSync(file, "utf8");
    // A JSON Web Token always starts with an encoded '{"', which is "eyJ".
    expect(content, file).not.toMatch(/eyJ[\w-]{10,}\.eyJ[\w-]{10,}\./);
    for (const [name, value] of Object.entries(secrets))
      expect(content.includes(value), `${name} in ${file}`).toBe(false);
  }
});

test("a signed-out invitee is taken to sign-in, with nothing refused by the page's policy", async ({
  page,
  browserName,
}) => {
  test.skip(
    browserName === "webkit",
    "WebKit refuses __Host- cookies on http://localhost; see the last test",
  );
  const violations: string[] = [];
  page.on("console", (message) => {
    if (/content security policy/i.test(message.text()))
      violations.push(message.text());
  });
  const token = "t".repeat(43);
  await page.goto(`/invitations/accept#token=${token}`);
  const signIn = page.getByRole("button", { name: "Sign in to accept" });
  await expect(signIn).toBeVisible();
  expect(page.url()).not.toContain(token);
  await signIn.click();
  // Keycloak's own sign-in form: the post and the step onward to the provider both went through.
  await expect(page.locator("#username")).toBeVisible();
  expect(page.url()).not.toContain(token);
  expect(violations).toEqual([]);
});

test("WebKit on plain HTTP refuses the console's cookies, so sign-in fails safely", async ({
  page,
  context,
  browserName,
}) => {
  test.skip(
    browserName !== "webkit",
    "Only WebKit (Safari) rejects these cookies locally",
  );
  await page.goto("/");
  await signIn(page);
  await expect(page.getByText("Sign-in could not be completed")).toBeVisible();
  const names = (await context.cookies(CONSOLE)).map((item) => item.name);
  expect(names).not.toContain(SESSION_COOKIE);
  const session = await page.request.get("/auth/session");
  expect(await session.json()).toEqual({ signedIn: false });
});
