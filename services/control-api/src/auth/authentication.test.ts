import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { after, before, test } from "node:test";
import { exportSPKI } from "jose";
import { loadConfig } from "../config.ts";
import { AppError } from "../errors.ts";
import { createTestApp, TEST_ENV } from "../testing.ts";
import { createTokenIssuer } from "./token-issuer.testing.ts";
import { createTokenVerifier, type Principal } from "./token-verifier.ts";

type Issuer = Awaited<ReturnType<typeof createTokenIssuer>>;
let issuer: Issuer;
before(async () => {
  issuer = await createTokenIssuer();
});
after(() => issuer?.close());

const verifierFor = (target: Issuer, keyRefreshCooldownMs?: number) =>
  createTokenVerifier(
    loadConfig({ ...TEST_ENV, ...target.env }),
    keyRefreshCooldownMs === undefined ? {} : { keyRefreshCooldownMs },
  );

const USER = {
  id: "0193d5f0-1111-7abc-8def-0123456789ab",
  email: "alice@example.test",
  displayName: "Alice Example",
};

async function createAuthenticatedApp() {
  const resolved: Principal[] = [];
  const testApp = await createTestApp({}, undefined, {
    verifyToken: verifierFor(issuer),
    resolveUser: async (principal) => {
      resolved.push(principal);
      return USER;
    },
  });
  const me = (authorization?: string) =>
    testApp.app.inject({
      url: "/api/v1/me",
      headers: authorization === undefined ? {} : { authorization },
    });
  return { ...testApp, me, resolved };
}

const encode = (value: object) =>
  Buffer.from(JSON.stringify(value)).toString("base64url");
const now = () => Math.floor(Date.now() / 1000);

test("a valid token identifies the user", async (t) => {
  const { me, close, resolved } = await createAuthenticatedApp();
  t.after(close);
  const response = await me(`Bearer ${await issuer.sign()}`);
  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.json(), USER);
  assert.deepEqual(resolved, [
    {
      issuer: issuer.env.OIDC_ISSUER_URL,
      subject: "subject-1",
      verifiedEmail: "alice@example.test",
      displayName: "Alice Example",
    },
  ]);
});

test("every invalid token gets the same 401 and reaches no user", async (t) => {
  const { me, close, resolved, rawLogs, logs } = await createAuthenticatedApp();
  t.after(close);
  const valid = await issuer.sign();
  const [header = "", payload = "", signature = ""] = valid.split(".");
  const claims = JSON.parse(Buffer.from(payload, "base64url").toString());
  const unpublished = await issuer.addKey("key-unpublished", false);
  const impostor = { ...(await issuer.addKey("x", false)), kid: "key-1" };

  // Signs with the public key as if it were a shared secret.
  const hmacInput = `${encode({ alg: "HS256", kid: "key-1" })}.${payload}`;
  const hmac = createHmac("sha256", await exportSPKI(issuer.key.publicKey))
    .update(hmacInput)
    .digest("base64url");

  const tokens: Record<string, string> = {
    expired: await issuer.sign({ exp: now() - 60 }),
    "not valid yet": await issuer.sign({ nbf: now() + 120 }),
    "no expiry": await issuer.sign({ exp: undefined }),
    "no issue time": await issuer.sign({ iat: undefined }),
    "no subject": await issuer.sign({ sub: undefined }),
    "empty subject": await issuer.sign({ sub: "" }),
    "wrong issuer": await issuer.sign({
      iss: "http://localhost:8081/realms/other",
    }),
    "issuer with a trailing slash": await issuer.sign({
      iss: `${issuer.env.OIDC_ISSUER_URL}/`,
    }),
    "wrong audience": await issuer.sign({ aud: "account" }),
    "wrong client": await issuer.sign({ azp: "another-client" }),
    "no client": await issuer.sign({ azp: undefined }),
    "an ID token": await issuer.sign({
      aud: "continuityos-console",
      typ: "ID",
    }),
    "unknown key": await issuer.sign({}, unpublished),
    "wrong key with a known ID": await issuer.sign({}, impostor),
    unsigned: `${encode({ alg: "none" })}.${payload}.`,
    "shared-secret signature": `${hmacInput}.${hmac}`,
    "changed claims": `${header}.${encode({ ...claims, sub: "someone-else" })}.${signature}`,
    "no signature": `${header}.${payload}.`,
    "not a token": "abc",
  };
  const authorizations: [string, string | undefined][] = [
    ["no header", undefined],
    ["empty header", ""],
    ["no token", "Bearer "],
    ["basic credentials", "Basic YWxpY2U6cHc="],
    ["token without a scheme", valid],
    ["two tokens", `Bearer ${valid} ${valid}`],
    ...Object.entries(tokens).map(
      ([name, token]) => [name, `Bearer ${token}`] as [string, string],
    ),
  ];
  for (const [name, authorization] of authorizations) {
    const response = await me(authorization);
    assert.equal(response.statusCode, 401, name);
    assert.equal(response.json().error.code, "UNAUTHENTICATED", name);
    assert.equal(response.headers["www-authenticate"], "Bearer", name);
    assert.equal(response.json().error.details, undefined, name);
  }
  assert.deepEqual(resolved, []);
  // Support can see why a token failed, but never the token itself.
  assert.ok(logs().some((line) => line.cause_code === "ERR_JWT_EXPIRED"));
  assert.ok(!rawLogs().includes(payload));
  assert.ok(!rawLogs().includes("alice@example.test"));
});

test("small clock differences are tolerated", async () => {
  const verify = verifierFor(issuer);
  await verify(await issuer.sign({ exp: now() - 10 }));
  await verify(await issuer.sign({ nbf: now() + 10 }));
});

test("an unverified or missing email is not trusted", async () => {
  const verify = verifierFor(issuer);
  for (const overrides of [
    { email_verified: false },
    { email_verified: undefined },
    { email: undefined },
  ]) {
    const principal = await verify(await issuer.sign(overrides));
    assert.equal(principal.verifiedEmail, null);
  }
});

test("tokens signed with a rotated key are accepted", async (t) => {
  const rotating = await createTokenIssuer();
  t.after(() => rotating.close());
  const verify = verifierFor(rotating, 0);
  await verify(await rotating.sign());
  const newKey = await rotating.addKey("key-2");
  await verify(await rotating.sign({}, newKey));
  // Tokens from the previous key stay valid while it is still published.
  await verify(await rotating.sign());
});

test("made-up key IDs cannot flood the identity provider", async (t) => {
  const target = await createTokenIssuer();
  t.after(() => target.close());
  const verify = verifierFor(target);
  await verify(await target.sign());
  for (let index = 0; index < 20; index += 1) {
    const signer = { ...target.key, kid: `made-up-${index}` };
    await assert.rejects(verify(await target.sign({}, signer)), {
      code: "UNAUTHENTICATED",
    });
  }
  assert.equal(target.requests(), 1);
});

test("unavailable signing keys give a 503, never acceptance", async (t) => {
  const offline = await createTokenIssuer();
  t.after(() => offline.close());
  offline.setAvailable(false);
  const verify = verifierFor(offline);
  const token = await offline.sign();
  await assert.rejects(verify(token), { code: "SERVICE_UNAVAILABLE" });
  offline.setAvailable(true);
  await verify(token);
  // Keys that are already known keep working through an outage.
  offline.setAvailable(false);
  await verify(token);
});

test("a disabled account gets a 403", async (t) => {
  const { app, close } = await createTestApp({}, undefined, {
    verifyToken: verifierFor(issuer),
    resolveUser: async () => {
      throw new AppError("ACCOUNT_DISABLED");
    },
  });
  t.after(close);
  const response = await app.inject({
    url: "/api/v1/me",
    headers: { authorization: `Bearer ${await issuer.sign()}` },
  });
  assert.equal(response.statusCode, 403);
  assert.equal(response.json().error.code, "ACCOUNT_DISABLED");
});

test("only health checks are reachable without a token", async (t) => {
  const { app, close } = await createTestApp();
  t.after(close);
  const open: string[] = [];
  for (const [path, operations] of Object.entries(app.swagger().paths ?? {})) {
    for (const method of Object.keys(operations as object)) {
      const response = await app.inject({
        method: method.toUpperCase() as "GET",
        url: path.replaceAll(/\{\w+\}/g, USER.id),
      });
      if (response.statusCode !== 401) open.push(`${method} ${path}`);
    }
  }
  assert.deepEqual(open, [
    "get /api/v1/health/live",
    "get /api/v1/health/ready",
  ]);
});
