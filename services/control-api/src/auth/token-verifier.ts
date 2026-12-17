import {
  createRemoteJWKSet,
  errors,
  type JWTVerifyGetKey,
  jwtVerify,
} from "jose";
import { z } from "zod";
import type { Config } from "../config.ts";
import { AppError } from "../errors.ts";

/** Who the identity provider says the caller is. Not yet a ContinuityOS user. */
export interface Principal {
  readonly issuer: string;
  readonly subject: string;
  /** Present only when the identity provider has verified it. */
  readonly verifiedEmail: string | null;
  readonly displayName: string | null;
}

export type VerifyToken = (token: string) => Promise<Principal>;

const claims = z.object({
  iss: z.string(),
  sub: z.string().min(1).max(255),
  azp: z.string(),
  email: z.string().max(320).optional(),
  email_verified: z.boolean().optional(),
  name: z.string().max(255).optional(),
});

/** Checks Keycloak access tokens as required by ADR-0005. */
export function createTokenVerifier(
  config: Config,
  options: { keyRefreshCooldownMs?: number } = {},
): VerifyToken {
  const remoteKeys = createRemoteJWKSet(new URL(config.OIDC_JWKS_URL), {
    timeoutDuration: 5_000,
    // Limits how often tokens with made-up key IDs can cause a request to Keycloak.
    cooldownDuration: options.keyRefreshCooldownMs ?? 30_000,
  });

  // Failing to fetch keys says nothing about the token, so it must not look like a bad token.
  const getKey: JWTVerifyGetKey = async (header, token) => {
    try {
      return await remoteKeys(header, token);
    } catch (error) {
      if (
        error instanceof errors.JWKSNoMatchingKey ||
        error instanceof errors.JWKSMultipleMatchingKeys
      )
        throw error;
      throw new AppError("SERVICE_UNAVAILABLE", { cause: error });
    }
  };

  return async (token) => {
    try {
      const { payload } = await jwtVerify(token, getKey, {
        algorithms: ["RS256"],
        issuer: config.OIDC_ISSUER_URL,
        audience: config.OIDC_AUDIENCE,
        requiredClaims: ["sub", "iat", "exp"],
        clockTolerance: 30,
      });
      const verified = claims.parse(payload);
      if (verified.azp !== config.OIDC_CLIENT_ID)
        throw new Error("The token was issued to a different client");
      return {
        issuer: verified.iss,
        subject: verified.sub,
        verifiedEmail:
          verified.email_verified === true ? (verified.email ?? null) : null,
        displayName: verified.name ?? null,
      };
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw new AppError("UNAUTHENTICATED", { cause: error });
    }
  };
}
