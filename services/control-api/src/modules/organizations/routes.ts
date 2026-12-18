import type { FastifyRequest } from "fastify";
import { z } from "zod";
import type { App } from "../../app.ts";
import type { Actor } from "../../audit.ts";
import { currentUser } from "../../auth/authentication.ts";
import type { TenantDatabase } from "../../database.ts";
import { errorEnvelope } from "../../errors.ts";
import { type Idempotency, idempotencyHeaders } from "../../idempotency.ts";
import { type CursorSigner, pageQuery } from "../../pagination.ts";
import {
  createOrganization,
  getOrganization,
  listOrganizations,
  renameOrganization,
} from "./organizations.ts";

export const organization = z
  .object({
    id: z.uuid(),
    name: z.string(),
    slug: z.string(),
    status: z.enum(["active", "archived"]),
    role: z.enum([
      "owner",
      "admin",
      "operator",
      "engineer",
      "viewer",
      "auditor",
    ]),
    createdAt: z.iso.datetime(),
    updatedAt: z.iso.datetime(),
  })
  .meta({
    id: "Organization",
    description: "An organization and the caller's role in it",
  });

// Control characters are invisible, and PostgreSQL cannot store NUL.
export const name = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .regex(/^\P{Cc}*$/u);
export const slug = z
  .string()
  .max(63)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);

const organizationParams = z.object({ organizationId: z.uuid() });

const actorOf = (request: FastifyRequest): Actor => ({
  userId: currentUser(request).id,
  requestId: request.id,
});

export function registerOrganizationRoutes(
  app: App,
  {
    database,
    cursors,
    idempotency,
  }: {
    database: TenantDatabase;
    cursors: CursorSigner;
    idempotency: Idempotency;
  },
): void {
  app.get(
    "/me/organizations",
    {
      schema: {
        operationId: "listMyOrganizations",
        tags: ["organizations"],
        summary: "Organizations in which the caller is an active member",
        querystring: pageQuery,
        response: {
          200: z.object({
            items: z.array(organization),
            nextCursor: z.string().nullable(),
          }),
          default: errorEnvelope,
        },
      },
    },
    (request) =>
      listOrganizations(
        database,
        cursors,
        currentUser(request).id,
        request.query,
      ),
  );

  app.post(
    "/organizations",
    {
      schema: {
        operationId: "createOrganization",
        tags: ["organizations"],
        summary: "Create an organization and become its owner",
        headers: idempotencyHeaders,
        body: z.strictObject({ name, slug }),
        response: { 201: organization, default: errorEnvelope },
      },
    },
    async (request, reply) => {
      const result = await createOrganization(
        database,
        idempotency,
        actorOf(request),
        request.body,
        request.headers["idempotency-key"],
      );
      if (result.replayed) reply.header("idempotent-replayed", "true");
      return reply.code(result.status).send(result.body);
    },
  );

  app.get(
    "/organizations/:organizationId",
    {
      schema: {
        operationId: "getOrganization",
        tags: ["organizations"],
        summary: "Organization details",
        params: organizationParams,
        response: { 200: organization, default: errorEnvelope },
      },
    },
    (request) =>
      getOrganization(
        database,
        currentUser(request).id,
        request.params.organizationId,
      ),
  );

  app.patch(
    "/organizations/:organizationId",
    {
      schema: {
        operationId: "updateOrganization",
        tags: ["organizations"],
        summary: "Rename an organization",
        params: organizationParams,
        body: z.strictObject({ name }),
        response: { 200: organization, default: errorEnvelope },
      },
    },
    (request) =>
      renameOrganization(
        database,
        actorOf(request),
        request.params.organizationId,
        request.body.name,
      ),
  );
}
