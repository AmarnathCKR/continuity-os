import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, expect, test } from "vitest";
import { OpenIdProvider, ProviderUnavailable } from "./oidc.ts";

/** A provider whose discovery document works but whose token endpoint is unreachable. */
let server: Server;
let issuer: string;
beforeAll(async () => {
  server = createServer((request, response) => {
    if (request.url !== "/.well-known/openid-configuration") {
      response.writeHead(404).end();
      return;
    }
    response.writeHead(200, { "content-type": "application/json" });
    response.end(
      JSON.stringify({
        issuer,
        authorization_endpoint: `${issuer}/auth`,
        // Nothing listens on port 9.
        token_endpoint: "http://127.0.0.1:9/token",
        jwks_uri: `${issuer}/certs`,
      }),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  issuer = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

test("an unreachable token endpoint means the provider is unavailable, not that sign-in was refused", async () => {
  const provider = new OpenIdProvider({
    issuer,
    clientId: "console",
    clientSecret: "secret",
    redirectUri: "http://localhost:3000/auth/callback",
    timeoutMs: 2_000,
  });
  const callback = new URL(
    "http://localhost:3000/auth/callback?state=s&code=c",
  );
  await expect(
    provider.exchangeCode(callback, {
      state: "s",
      nonce: "n",
      codeVerifier: "v".repeat(43),
    }),
  ).rejects.toBeInstanceOf(ProviderUnavailable);
});
