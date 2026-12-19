import * as client from "openid-client";

export interface TokenSet {
  readonly accessToken: string;
  readonly refreshToken: string;
  /** Absent from some refresh responses; keep the previous one then. */
  readonly idToken?: string;
  /** Milliseconds since the epoch. */
  readonly accessTokenExpiresAt: number;
}

export interface Identity {
  readonly subject: string;
  readonly name: string | null;
  readonly email: string | null;
}

/** The provider refused a refresh token: the session cannot continue. */
export class RefreshRejected extends Error {
  override name = "RefreshRejected";
}

/** The provider could not be reached or answered unexpectedly. Retryable. */
export class ProviderUnavailable extends Error {
  override name = "ProviderUnavailable";
}

/** Keycloak, or any OIDC provider, as the console server uses it (ADR-0005). */
export interface IdentityProvider {
  authorizationUrl(request: {
    state: string;
    nonce: string;
    codeChallenge: string;
  }): Promise<URL>;
  /** Validates the response and the ID token's signature, issuer, audience, expiry and nonce. */
  exchangeCode(
    callbackUrl: URL,
    checks: { state: string; nonce: string; codeVerifier: string },
  ): Promise<{ tokens: TokenSet; identity: Identity }>;
  refresh(refreshToken: string): Promise<TokenSet>;
  revoke(refreshToken: string): Promise<void>;
  endSessionUrl(idToken: string, postLogoutRedirectUri: string): Promise<URL>;
}

const isLoopback = (url: URL) =>
  ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);

/** Connects to the provider on first use and again after a failed discovery. */
export class OpenIdProvider implements IdentityProvider {
  readonly #issuer: URL;
  readonly #clientId: string;
  readonly #clientSecret: string;
  readonly #redirectUri: string;
  readonly #timeoutSeconds: number;
  #configuration: Promise<client.Configuration> | undefined;

  constructor(options: {
    issuer: string;
    clientId: string;
    clientSecret: string;
    redirectUri: string;
    timeoutMs: number;
  }) {
    this.#issuer = new URL(options.issuer);
    this.#clientId = options.clientId;
    this.#clientSecret = options.clientSecret;
    this.#redirectUri = options.redirectUri;
    this.#timeoutSeconds = Math.max(1, Math.ceil(options.timeoutMs / 1000));
  }

  async authorizationUrl(request: {
    state: string;
    nonce: string;
    codeChallenge: string;
  }): Promise<URL> {
    return client.buildAuthorizationUrl(await this.#config(), {
      redirect_uri: this.#redirectUri,
      scope: "openid profile email",
      state: request.state,
      nonce: request.nonce,
      code_challenge: request.codeChallenge,
      code_challenge_method: "S256",
    });
  }

  async exchangeCode(
    callbackUrl: URL,
    checks: { state: string; nonce: string; codeVerifier: string },
  ): Promise<{ tokens: TokenSet; identity: Identity }> {
    const configuration = await this.#config();
    let response: Awaited<ReturnType<typeof client.authorizationCodeGrant>>;
    try {
      response = await client.authorizationCodeGrant(
        configuration,
        callbackUrl,
        {
          expectedState: checks.state,
          expectedNonce: checks.nonce,
          pkceCodeVerifier: checks.codeVerifier,
          idTokenExpected: true,
        },
      );
    } catch (error) {
      // The token or key endpoint did not answer: an outage, not a refused sign-in.
      if (isUnreachable(error))
        throw new ProviderUnavailable("Code exchange failed", { cause: error });
      throw error;
    }
    const claims = response.claims();
    if (!claims) throw new Error("The provider returned no ID token");
    const text = (value: unknown) =>
      typeof value === "string" && value !== "" ? value : null;
    return {
      tokens: toTokenSet(response),
      identity: {
        subject: claims.sub,
        name: text(claims.name) ?? text(claims.preferred_username),
        email: claims.email_verified === true ? text(claims.email) : null,
      },
    };
  }

  async refresh(refreshToken: string): Promise<TokenSet> {
    const configuration = await this.#config();
    try {
      return toTokenSet(
        await client.refreshTokenGrant(configuration, refreshToken),
      );
    } catch (error) {
      // Revoked, reused or expired: Keycloak ends the session, so must we.
      if (
        error instanceof client.ResponseBodyError &&
        error.error === "invalid_grant"
      )
        throw new RefreshRejected(error.error, { cause: error });
      throw new ProviderUnavailable("Refresh failed", { cause: error });
    }
  }

  async revoke(refreshToken: string): Promise<void> {
    await client.tokenRevocation(await this.#config(), refreshToken, {
      token_type_hint: "refresh_token",
    });
  }

  async endSessionUrl(
    idToken: string,
    postLogoutRedirectUri: string,
  ): Promise<URL> {
    return client.buildEndSessionUrl(await this.#config(), {
      id_token_hint: idToken,
      post_logout_redirect_uri: postLogoutRedirectUri,
    });
  }

  #config(): Promise<client.Configuration> {
    this.#configuration ??= client
      .discovery(
        this.#issuer,
        this.#clientId,
        undefined,
        client.ClientSecretBasic(this.#clientSecret),
        {
          timeout: this.#timeoutSeconds,
          execute: [
            // Checks ID token signatures against the provider's published keys.
            client.enableNonRepudiationChecks,
            // Plain HTTP only for a provider on this machine; configuration rejects anything else.
            ...(isLoopback(this.#issuer) ? [client.allowInsecureRequests] : []),
          ],
        },
      )
      .catch((error: unknown) => {
        this.#configuration = undefined;
        throw new ProviderUnavailable("Discovery failed", { cause: error });
      });
    return this.#configuration;
  }
}

/** A network failure or time-out from fetch, as opposed to an answer that failed a check. */
function isUnreachable(error: unknown): boolean {
  return (
    (error instanceof TypeError && error.message === "fetch failed") ||
    (error instanceof DOMException &&
      (error.name === "TimeoutError" || error.name === "AbortError"))
  );
}

function toTokenSet(
  response: client.TokenEndpointResponse & client.TokenEndpointResponseHelpers,
): TokenSet {
  if (!response.refresh_token)
    throw new Error("The provider returned no refresh token");
  return {
    accessToken: response.access_token,
    refreshToken: response.refresh_token,
    ...(response.id_token !== undefined && { idToken: response.id_token }),
    accessTokenExpiresAt: Date.now() + (response.expiresIn() ?? 0) * 1000,
  };
}
