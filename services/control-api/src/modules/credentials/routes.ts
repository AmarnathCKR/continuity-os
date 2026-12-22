import type { FastifyRequest } from "fastify";
import { z } from "zod";
import type { App } from "../../app.ts";
import type { Actor } from "../../audit.ts";
import { currentUser } from "../../auth/authentication.ts";
import type { Config } from "../../config.ts";
import type { TenantDatabase } from "../../database.ts";
import { errorEnvelope } from "../../errors.ts";
import { type Idempotency, idempotencyHeaders } from "../../idempotency.ts";
import { type CursorSigner, pageQuery } from "../../pagination.ts";
import {
  createAgentCredential,
  listAgentCredentials,
  MAX_ACTIVE_PER_ENVIRONMENT,
  revokeAgentCredential,
} from "./credentials.ts";

// One line of visible text: no control, format or separator characters, which could hide or reorder
// what the console shows.
const credentialName = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .regex(/^[^\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]*$/u)
  .describe("A label for people, such as the producer's name");

const agentCredential = z
  .object({
    id: z.uuid(),
    name: z.string(),
    environmentId: z.uuid(),
    serviceId: z.uuid().nullable(),
    scopes: z.array(z.enum(["events:write"])),
    status: z.enum(["active", "expired", "revoked"]),
    expiresAt: z.iso.datetime(),
    createdBy: z.uuid(),
    createdAt: z.iso.datetime(),
    revokedAt: z.iso.datetime().nullable(),
    revokedBy: z.uuid().nullable(),
  })
  .meta({ id: "AgentCredential" });

const organizationParams = z.object({ organizationId: z.uuid() });

const actorOf = (request: FastifyRequest): Actor => ({
  userId: currentUser(request).id,
  requestId: request.id,
});

/** Agent credentials for event producers (ADR-0008, sections 1 and 6). */
export function registerCredentialRoutes(
  app: App,
  {
    database,
    cursors,
    idempotency,
    config,
  }: {
    database: TenantDatabase;
    cursors: CursorSigner;
    idempotency: Idempotency;
    config: Config;
  },
): void {
  const base = "/organizations/:organizationId/agent-credentials";

  app.get(
    base,
    {
      schema: {
        operationId: "listAgentCredentials",
        tags: ["credentials"],
        summary: "Agent credentials of an organization, newest first",
        description:
          "Tokens are never listed: they are shown once, at creation.",
        params: organizationParams,
        querystring: pageQuery.extend({ environmentId: z.uuid().optional() }),
        response: {
          200: z.object({
            items: z.array(agentCredential),
            nextCursor: z.string().nullable(),
          }),
          default: errorEnvelope,
        },
      },
    },
    (request) =>
      listAgentCredentials(
        database,
        cursors,
        currentUser(request).id,
        request.params.organizationId,
        request.query,
      ),
  );

  app.post(
    base,
    {
      schema: {
        operationId: "createAgentCredential",
        tags: ["credentials"],
        summary: "Create an agent credential",
        description: `Returns \`token\` only once: store it in the producer's secret store. A repeated request returns the credential as it was created, without the token. The environment's project and system must be active, and a service must be linked to the environment. An environment has at most ${MAX_ACTIVE_PER_ENVIRONMENT} active credentials. Each expires after \`AGENT_CREDENTIAL_TTL_DAYS\`. If the response is lost, the token cannot be recovered: revoke that credential and create another.`,
        params: organizationParams,
        headers: idempotencyHeaders,
        body: z.strictObject({
          name: credentialName,
          environmentId: z.uuid(),
          serviceId: z
            .uuid()
            .optional()
            .describe("Limits the credential to events from this service"),
        }),
        response: {
          201: z.object({
            credential: agentCredential,
            token: z
              .string()
              .regex(/^cos_agent_[A-Za-z0-9_-]{43}$/)
              .optional()
              .describe(
                "The bearer token for the ingestion gateway: `cos_agent_` and 43 base64url characters",
              ),
          }),
          default: errorEnvelope,
        },
      },
    },
    async (request, reply) => {
      const { status, ...result } = await createAgentCredential(
        database,
        idempotency,
        actorOf(request),
        request.params.organizationId,
        request.body,
        {
          key: request.headers["idempotency-key"],
          ttlDays: config.AGENT_CREDENTIAL_TTL_DAYS,
        },
      );
      if (result.token === undefined)
        reply.header("idempotent-replayed", "true");
      // The response can hold the token, which no cache may keep.
      reply.header("cache-control", "no-store");
      return reply.code(status).send(result);
    },
  );

  app.post(
    `${base}/:credentialId/revoke`,
    {
      schema: {
        operationId: "revokeAgentCredential",
        tags: ["credentials"],
        summary: "Revoke an agent credential",
        description:
          "Takes effect immediately, after batches already being written, and cannot be undone. Revoking a revoked credential changes nothing. A 503 means the outcome is unknown: send it again until it returns 200 with status `revoked`.",
        params: organizationParams.extend({ credentialId: z.uuid() }),
        response: { 200: agentCredential, default: errorEnvelope },
      },
    },
    (request) =>
      revokeAgentCredential(
        database,
        actorOf(request),
        request.params.organizationId,
        request.params.credentialId,
      ),
  );
}
