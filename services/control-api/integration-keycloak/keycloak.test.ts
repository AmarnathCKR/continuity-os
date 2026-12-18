import assert from "node:assert/strict";
import { test } from "node:test";
import { createTestDatabase } from "../integration/harness.ts";
import { createTokenVerifier } from "../src/auth/token-verifier.ts";
import { resolveUser } from "../src/modules/users/users.ts";
import { createTestApp } from "../src/testing.ts";
import {
  adminApi,
  authorizationUrl,
  keycloak,
  obtainCode,
  requestTokens,
  signIn,
  signInToAccountConsole,
} from "./sign-in.ts";

const oidc = {
  OIDC_ISSUER_URL: keycloak.OIDC_ISSUER_URL ?? "",
  OIDC_JWKS_URL: keycloak.OIDC_JWKS_URL ?? "",
  OIDC_AUDIENCE: keycloak.OIDC_AUDIENCE ?? "",
  OIDC_CLIENT_ID: keycloak.OIDC_CLIENT_ID ?? "",
};

test("a Keycloak user reaches /me, and an ID token does not", async (t) => {
  const database = await createTestDatabase();
  const tenants = database.open(oidc);
  const { app, close } = await createTestApp(oidc, undefined, {
    verifyToken: createTokenVerifier({ ...database.config, ...oidc }),
    resolveUser: (principal) => resolveUser(tenants, principal),
  });
  t.after(async () => {
    await close();
    await tenants.close();
    await database.drop();
  });
  const me = (token: string) =>
    app.inject({
      url: "/api/v1/me",
      headers: { authorization: `Bearer ${token}` },
    });

  const alice = await signIn("alice");
  const first = await me(alice.access_token);
  assert.equal(first.statusCode, 200, first.body);
  assert.equal(first.json().email, "alice@example.test");
  assert.equal(first.json().displayName, "Alice Example");
  assert.equal((await me(alice.access_token)).json().id, first.json().id);

  const bob = await me((await signIn("bob")).access_token);
  assert.notEqual(bob.json().id, first.json().id);

  assert.equal((await me(alice.id_token)).statusCode, 401);
  assert.equal((await me(alice.refresh_token)).statusCode, 401);
});

test("the client needs its secret and PKCE", async () => {
  const { code, verifier } = await obtainCode("alice");
  const exchange = {
    grant_type: "authorization_code",
    code,
    code_verifier: verifier,
    redirect_uri: keycloak.OIDC_REDIRECT_URI ?? "",
  };
  assert.equal((await requestTokens(exchange, "wrong")).status, 401);

  for (const parameters of [
    {},
    { code_challenge: "a".repeat(43), code_challenge_method: "plain" },
  ]) {
    const response = await fetch(authorizationUrl(parameters), {
      redirect: "manual",
    });
    assert.match(
      response.headers.get("location") ?? "",
      /error=invalid_request/,
    );
  }
});

test("password sign-in outside Keycloak's own page is disabled", async () => {
  const { body } = await requestTokens({
    grant_type: "password",
    username: "alice",
    password: keycloak.DEV_USER_PASSWORD ?? "",
  });
  assert.equal(body.error, "unauthorized_client");
});

test("a refresh token works once, and reuse ends the session", async () => {
  const { refresh_token: first } = await signIn("carol");
  const refresh = (token: string) =>
    requestTokens({ grant_type: "refresh_token", refresh_token: token });
  const rotated = await refresh(first);
  assert.equal(rotated.status, 200);
  assert.notEqual(rotated.body.refresh_token, first);
  assert.equal((await refresh(first)).status, 400);
  assert.equal((await refresh(rotated.body.refresh_token)).status, 400);
});

test("changing your own email in Keycloak removes its verified status", async () => {
  // Otherwise anyone could take an invitation sent to another address (ADR-0005).
  const admin = await adminApi();
  const [carol] = (await (
    await admin("/users?username=carol&exact=true")
  ).json()) as {
    id: string;
  }[];
  assert.ok(carol);
  try {
    const token = await signInToAccountConsole("carol");
    const account = `${keycloak.OIDC_ISSUER_URL}/account/`;
    const headers = {
      authorization: `Bearer ${token}`,
      accept: "application/json",
      "content-type": "application/json",
    };
    const profile = (await (
      await fetch(account, { headers })
    ).json()) as object;
    const changed = await fetch(account, {
      method: "POST",
      headers,
      body: JSON.stringify({ ...profile, email: "someone-else@example.test" }),
    });
    assert.equal(changed.status, 204);
    const after = (await (await admin(`/users/${carol.id}`)).json()) as {
      email: string;
      emailVerified: boolean;
    };
    assert.equal(after.email, "someone-else@example.test");
    assert.equal(after.emailVerified, false);
  } finally {
    await admin(`/users/${carol.id}`, {
      method: "PUT",
      body: JSON.stringify({
        email: "carol@example.test",
        emailVerified: true,
      }),
    });
  }
});
