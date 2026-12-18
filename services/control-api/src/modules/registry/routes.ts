import type { FastifyRequest } from "fastify";
import { z } from "zod";
import type { App } from "../../app.ts";
import type { Actor } from "../../audit.ts";
import { currentUser } from "../../auth/authentication.ts";
import type { TenantDatabase } from "../../database.ts";
import { errorEnvelope } from "../../errors.ts";
import { type Idempotency, idempotencyHeaders } from "../../idempotency.ts";
import type { CursorSigner } from "../../pagination.ts";
import { name, slug } from "../organizations/routes.ts";
import { listQuery } from "./listing.ts";
import {
  createProject,
  getProject,
  listProjects,
  updateProject,
} from "./projects.ts";
import {
  createSystem,
  getSystem,
  listSystems,
  updateSystem,
} from "./systems.ts";

const status = z.enum(["active", "archived"]);

// Line breaks and tabs are allowed. Other control characters are invisible, and NUL cannot be stored.
const description = z
  .string()
  .trim()
  .max(1_000)
  .regex(/^(?:[^\p{Cc}]|[\t\n\r])*$/u)
  .nullable()
  .describe("An empty string removes the description");
const owner = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .regex(/^\P{Cc}*$/u)
  .nullable()
  .describe("The responsible team or person, as free text");
const tags = z
  .array(
    z
      .string()
      .max(50)
      .regex(/^[a-z0-9]+(?:[-.:][a-z0-9]+)*$/),
  )
  .max(20)
  .describe("Repeated tags are kept once");

const project = z
  .object({
    id: z.uuid(),
    name: z.string(),
    slug: z.string(),
    description: z.string().nullable(),
    status,
    createdAt: z.iso.datetime(),
    updatedAt: z.iso.datetime(),
  })
  .meta({ id: "Project" });

const system = z
  .object({
    id: z.uuid(),
    projectId: z.uuid(),
    name: z.string(),
    slug: z.string(),
    owner: z.string().nullable(),
    tags: z.array(z.string()),
    status,
    createdAt: z.iso.datetime(),
    updatedAt: z.iso.datetime(),
  })
  .meta({ id: "System" });

const organizationParams = z.object({ organizationId: z.uuid() });
const page = <T extends z.ZodType>(item: T) =>
  z.object({ items: z.array(item), nextCursor: z.string().nullable() });
const atLeastOne = (body: object) =>
  Object.values(body).some((value) => value !== undefined);

const actorOf = (request: FastifyRequest): Actor => ({
  userId: currentUser(request).id,
  requestId: request.id,
});

/** Projects and systems (ADR-0004, section 7). Archiving is a PATCH of `status`. */
export function registerRegistryRoutes(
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
  const projects = "/organizations/:organizationId/projects";
  const systems = "/organizations/:organizationId/systems";

  app.get(
    projects,
    {
      schema: {
        operationId: "listProjects",
        tags: ["registry"],
        summary: "Projects of an organization, newest first by default",
        params: organizationParams,
        querystring: listQuery.extend({ status: status.optional() }),
        response: { 200: page(project), default: errorEnvelope },
      },
    },
    (request) =>
      listProjects(
        database,
        cursors,
        currentUser(request).id,
        request.params.organizationId,
        request.query,
      ),
  );

  app.post(
    projects,
    {
      schema: {
        operationId: "createProject",
        tags: ["registry"],
        summary: "Create a project",
        description:
          "Slugs are unique within the organization and never change.",
        params: organizationParams,
        headers: idempotencyHeaders,
        body: z.strictObject({
          name,
          slug,
          description: description.optional(),
        }),
        response: { 201: project, default: errorEnvelope },
      },
    },
    async (request, reply) => {
      const result = await createProject(
        database,
        idempotency,
        actorOf(request),
        request.params.organizationId,
        request.body,
        request.headers["idempotency-key"],
      );
      if (result.replayed) reply.header("idempotent-replayed", "true");
      return reply.code(result.status).send(result.body);
    },
  );

  app.get(
    `${projects}/:projectId`,
    {
      schema: {
        operationId: "getProject",
        tags: ["registry"],
        summary: "Project details",
        params: organizationParams.extend({ projectId: z.uuid() }),
        response: { 200: project, default: errorEnvelope },
      },
    },
    (request) =>
      getProject(
        database,
        currentUser(request).id,
        request.params.organizationId,
        request.params.projectId,
      ),
  );

  app.patch(
    `${projects}/:projectId`,
    {
      schema: {
        operationId: "updateProject",
        tags: ["registry"],
        summary: "Rename, describe, archive or restore a project",
        description:
          "An archived project keeps its systems but accepts no new ones.",
        params: organizationParams.extend({ projectId: z.uuid() }),
        body: z
          .strictObject({
            name: name.optional(),
            description: description.optional(),
            status: status.optional(),
          })
          .refine(atLeastOne, { message: "Set at least one field" }),
        response: { 200: project, default: errorEnvelope },
      },
    },
    (request) =>
      updateProject(
        database,
        actorOf(request),
        request.params.organizationId,
        request.params.projectId,
        request.body,
      ),
  );

  app.get(
    systems,
    {
      schema: {
        operationId: "listSystems",
        tags: ["registry"],
        summary: "Systems of an organization, newest first by default",
        params: organizationParams,
        querystring: listQuery.extend({
          projectId: z.uuid().optional(),
          status: status.optional(),
        }),
        response: { 200: page(system), default: errorEnvelope },
      },
    },
    (request) =>
      listSystems(
        database,
        cursors,
        currentUser(request).id,
        request.params.organizationId,
        request.query,
      ),
  );

  app.post(
    systems,
    {
      schema: {
        operationId: "createSystem",
        tags: ["registry"],
        summary: "Register a system in a project",
        description:
          "The project must be active. Slugs are unique within the organization and never change.",
        params: organizationParams,
        headers: idempotencyHeaders,
        body: z.strictObject({
          projectId: z.uuid(),
          name,
          slug,
          owner: owner.optional(),
          tags: tags.optional(),
        }),
        response: { 201: system, default: errorEnvelope },
      },
    },
    async (request, reply) => {
      const result = await createSystem(
        database,
        idempotency,
        actorOf(request),
        request.params.organizationId,
        request.body,
        request.headers["idempotency-key"],
      );
      if (result.replayed) reply.header("idempotent-replayed", "true");
      return reply.code(result.status).send(result.body);
    },
  );

  app.get(
    `${systems}/:systemId`,
    {
      schema: {
        operationId: "getSystem",
        tags: ["registry"],
        summary: "System details",
        params: organizationParams.extend({ systemId: z.uuid() }),
        response: { 200: system, default: errorEnvelope },
      },
    },
    (request) =>
      getSystem(
        database,
        currentUser(request).id,
        request.params.organizationId,
        request.params.systemId,
      ),
  );

  app.patch(
    `${systems}/:systemId`,
    {
      schema: {
        operationId: "updateSystem",
        tags: ["registry"],
        summary: "Change a system's name, owner, tags or status",
        description: "A system's project and slug never change.",
        params: organizationParams.extend({ systemId: z.uuid() }),
        body: z
          .strictObject({
            name: name.optional(),
            owner: owner.optional(),
            tags: tags.optional(),
            status: status.optional(),
          })
          .refine(atLeastOne, { message: "Set at least one field" }),
        response: { 200: system, default: errorEnvelope },
      },
    },
    (request) =>
      updateSystem(
        database,
        actorOf(request),
        request.params.organizationId,
        request.params.systemId,
        request.body,
      ),
  );
}
