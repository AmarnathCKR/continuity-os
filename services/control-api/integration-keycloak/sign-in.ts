import { createHash, randomBytes } from "node:crypto";
import { readRootEnv } from "../scripts/root-env.ts";

export const keycloak = readRootEnv([
  "OIDC_ISSUER_URL",
  "OIDC_JWKS_URL",
  "OIDC_AUDIENCE",
  "OIDC_CLIENT_ID",
  "OIDC_CLIENT_SECRET",
  "OIDC_REDIRECT_URI",
  "DEV_USER_PASSWORD",
]) as Record<string, string>;

const endpoint = (name: string) =>
  `${keycloak.OIDC_ISSUER_URL}/protocol/openid-connect/${name}`;

export interface Tokens {
  access_token: string;
  id_token: string;
  refresh_token: string;
}

export function authorizationUrl(overrides: Record<string, string> = {}) {
  const url = new URL(endpoint("auth"));
  url.search = new URLSearchParams({
    client_id: keycloak.OIDC_CLIENT_ID ?? "",
    redirect_uri: keycloak.OIDC_REDIRECT_URI ?? "",
    response_type: "code",
    scope: "openid",
    state: "state",
    nonce: "nonce",
    ...overrides,
  }).toString();
  return url;
}

export async function requestTokens(
  parameters: Record<string, string>,
  secret: string | undefined = keycloak.OIDC_CLIENT_SECRET,
): Promise<{ status: number; body: Tokens & { error?: string } }> {
  const response = await fetch(endpoint("token"), {
    method: "POST",
    body: new URLSearchParams({
      client_id: keycloak.OIDC_CLIENT_ID ?? "",
      ...(secret !== undefined && { client_secret: secret }),
      ...parameters,
    }),
  });
  return {
    status: response.status,
    body: (await response.json()) as Tokens & { error?: string },
  };
}

/** Signs in through Keycloak's own form, as a browser does: authorization code with PKCE. */
export async function obtainCode(
  username: string,
): Promise<{ code: string; verifier: string }> {
  const verifier = randomBytes(32).toString("base64url");
  const page = await fetch(
    authorizationUrl({
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
      code_challenge_method: "S256",
    }),
  );
  const action = /<form[^>]*\baction="([^"]+)"/.exec(await page.text())?.[1];
  if (!action) throw new Error("Keycloak did not show a sign-in form");
  const response = await fetch(action.replaceAll("&amp;", "&"), {
    method: "POST",
    redirect: "manual",
    headers: {
      cookie: page.headers
        .getSetCookie()
        .map((cookie) => cookie.split(";")[0])
        .join("; "),
    },
    body: new URLSearchParams({
      username,
      password: keycloak.DEV_USER_PASSWORD ?? "",
    }),
  });
  const location = response.headers.get("location");
  const code = location && new URL(location).searchParams.get("code");
  if (!code)
    throw new Error(`Sign-in failed. Run \`make keycloak-bootstrap\`.`);
  return { code, verifier };
}

export async function signIn(username: string): Promise<Tokens> {
  const { code, verifier } = await obtainCode(username);
  const { status, body } = await requestTokens({
    grant_type: "authorization_code",
    code,
    code_verifier: verifier,
    redirect_uri: keycloak.OIDC_REDIRECT_URI ?? "",
  });
  if (status !== 200) throw new Error(`Token request failed: ${body.error}`);
  return body;
}
