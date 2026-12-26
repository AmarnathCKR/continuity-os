import { randomUUID } from "node:crypto";
import type { Role } from "../src/database-schema.ts";
import { AppError } from "../src/errors.ts";
import { resolveUser } from "../src/modules/users/users.ts";
import { createTestApp } from "../src/testing.ts";
import { createTestDatabase, query } from "./harness.ts";

export interface User {
  readonly id: string;
  readonly name: string;
}

/** The real API on a real database. Only token verification is replaced: the token is a user name. */
export async function createTestApi(settings: Record<string, string> = {}) {
  const database = await createTestDatabase();
  const tenants = database.open({ DB_POOL_MAX: "10" });
  const testApp = await createTestApp(settings, undefined, {
    database: tenants,
    verifyToken: async (token) => {
      if (token === "invalid") throw new AppError("UNAUTHENTICATED");
      return {
        issuer: "https://issuer.test",
        subject: token,
        // Tokens for names starting with "unverified" carry no verified email.
        verifiedEmail: token.startsWith("unverified")
          ? null
          : `${token}@example.test`,
        displayName: token,
      };
    },
    resolveUser: (principal) => resolveUser(tenants, principal),
  });

  const send = async (
    user: User | string,
    method: string,
    path: string,
    payload?: object,
    headers: Record<string, string> = {},
  ) => {
    const response = await testApp.app.inject({
      method: method as "GET",
      url: `/api/v1${path}`,
      headers: {
        authorization: `Bearer ${typeof user === "string" ? user : user.name}`,
        // A new key for every request, unless a test sets one.
        ...(method === "POST" && { "idempotency-key": randomUUID() }),
        ...headers,
      },
      ...(payload && { payload }),
    });
    return {
      status: response.statusCode,
      body: response.json(),
      requestId: response.headers["x-request-id"],
      replayed: response.headers["idempotent-replayed"] === "true",
    };
  };

  return {
    ...testApp,
    database,
    tenants,
    send,
    /** Reads or changes data as the superuser, outside the rules under test. */
    sql: <T extends object>(text: string, values?: unknown[]) =>
      query<T>(database.adminUrl, text, values),
    async createUser(name: string): Promise<User> {
      return { id: (await send(name, "GET", "/me")).body.id, name };
    },
    async createOrganization(owner: User, name = "Example"): Promise<string> {
      const { body } = await send(owner, "POST", "/organizations", {
        name,
        slug: "example",
      });
      return body.id;
    },
    async addMember(organizationId: string, user: User, role: Role) {
      await query(
        database.adminUrl,
        "INSERT INTO memberships (tenant_id, user_id, role) VALUES ($1, $2, $3)",
        [organizationId, user.id, role],
      );
    },
    async close() {
      await testApp.close();
      await tenants.close();
      await database.drop();
    },
  };
}

export type TestApi = Awaited<ReturnType<typeof createTestApi>>;
