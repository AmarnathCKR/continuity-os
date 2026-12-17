import type { FastifyRequest } from "fastify";
import type { App } from "../app.ts";
import { AppError } from "../errors.ts";
import type { CurrentUser } from "../modules/users/users.ts";
import type { Principal, VerifyToken } from "./token-verifier.ts";

const currentUsers = new WeakMap<FastifyRequest, CurrentUser>();

/** Every route in this scope requires a valid token. Runs before the request body is read. */
export function requireAuthentication(
  scope: App,
  dependencies: {
    verifyToken: VerifyToken;
    resolveUser: (principal: Principal) => Promise<CurrentUser>;
  },
): void {
  scope.addHook("onRequest", async (request) => {
    const token = /^Bearer ([\w.~+/-]+=*)$/i.exec(
      request.headers.authorization ?? "",
    )?.[1];
    if (!token) throw new AppError("UNAUTHENTICATED");
    const principal = await dependencies.verifyToken(token);
    currentUsers.set(request, await dependencies.resolveUser(principal));
  });
}

/** For logs only. Returns undefined when the caller was not authenticated. */
export function findCurrentUserId(request: FastifyRequest): string | undefined {
  return currentUsers.get(request)?.id;
}

/** Fails if the route was registered outside an authenticated scope. */
export function currentUser(request: FastifyRequest): CurrentUser {
  const user = currentUsers.get(request);
  if (!user) throw new Error("No authenticated user on this request");
  return user;
}
