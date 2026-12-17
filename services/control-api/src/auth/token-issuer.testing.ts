import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { type CryptoKey, exportJWK, generateKeyPair, SignJWT } from "jose";

/** Stands in for Keycloak: serves public keys and signs tokens like Keycloak's. */
export async function createTokenIssuer() {
  const issuer = "http://localhost:8081/realms/continuityos";
  const published: object[] = [];
  let available = true;
  let requests = 0;
  const server = createServer((_request, response) => {
    requests += 1;
    response.writeHead(available ? 200 : 503, {
      "content-type": "application/json",
    });
    response.end(available ? JSON.stringify({ keys: published }) : "");
  });
  await new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve()),
  );

  const addKey = async (kid: string, publish = true) => {
    const { publicKey, privateKey } = await generateKeyPair("RS256", {
      extractable: true,
    });
    const jwk = {
      ...(await exportJWK(publicKey)),
      kid,
      alg: "RS256",
      use: "sig",
    };
    if (publish) published.push(jwk);
    return { kid, privateKey, publicKey };
  };
  const key = await addKey("key-1");

  return {
    key,
    addKey,
    env: {
      OIDC_ISSUER_URL: issuer,
      OIDC_JWKS_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}/certs`,
    },
    requests: () => requests,
    setAvailable(value: boolean) {
      available = value;
    },
    /** Signs a valid token. An override of `undefined` removes that claim. */
    sign(
      overrides: Record<string, unknown> = {},
      signer: { kid: string; privateKey: CryptoKey } = key,
      alg = "RS256",
    ): Promise<string> {
      const now = Math.floor(Date.now() / 1000);
      const payload = {
        iss: issuer,
        sub: "subject-1",
        aud: ["continuityos-api", "account"],
        azp: "continuityos-console",
        typ: "Bearer",
        iat: now,
        exp: now + 300,
        email: "alice@example.test",
        email_verified: true,
        name: "Alice Example",
        ...overrides,
      };
      return new SignJWT(JSON.parse(JSON.stringify(payload)))
        .setProtectedHeader({ alg, kid: signer.kid, typ: "JWT" })
        .sign(signer.privateKey);
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}
