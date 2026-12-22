import { z } from "zod";
import type { App } from "../../app.ts";
import { currentUser } from "../../auth/authentication.ts";
import type { TenantDatabase } from "../../database.ts";
import { errorEnvelope } from "../../errors.ts";
import { type CursorSigner, pageQuery } from "../../pagination.ts";
import { getEvent, listCorrelations, listEvents } from "./events.ts";
import { correlation, eventDetail, listedEvent } from "./schemas.ts";

// In UTC, as PostgreSQL accepts fewer offsets than ISO 8601 allows, and no year 0. At most 9 fraction digits,
// as at ingestion: PostgreSQL refuses very long ones.
const instant = z.iso
  .datetime()
  .refine(
    (value) => !value.startsWith("0000") && !/\.\d{10}/.test(value),
    "Must be after year 0, with at most 9 fraction digits",
  );

const eventQuery = pageQuery.extend({
  order: z
    .enum(["asc", "desc"])
    .default("desc")
    .describe("By event time: use `asc` for a correlation's timeline"),
  environmentId: z.uuid().optional(),
  systemId: z.uuid().optional(),
  serviceId: z.uuid().optional(),
  credentialId: z
    .uuid()
    .optional()
    .describe("The agent credential that accepted the event"),
  type: z
    .string()
    .regex(/^[a-z0-9._-]{1,128}$/)
    .optional(),
  correlationId: z
    .string()
    .min(1)
    // Characters, not UTF-16 units, as at ingestion. PostgreSQL cannot compare with U+0000.
    .refine((value) => [...value].length <= 128 && !value.includes("\0"))
    .optional()
    .describe("1 to 128 characters"),
  from: instant.optional().describe("Event time in UTC, inclusive"),
  to: instant.optional().describe("Event time in UTC, exclusive"),
});

const organizationParams = z.object({ organizationId: z.uuid() });
const page = <T extends z.ZodType>(item: T) =>
  z.object({ items: z.array(item), nextCursor: z.string().nullable() });

/** Stored events and their correlations (ADR-0008, section 6). They are read-only. */
export function registerEventRoutes(
  app: App,
  { database, cursors }: { database: TenantDatabase; cursors: CursorSigner },
): void {
  const organization = "/organizations/:organizationId";

  app.get(
    `${organization}/events`,
    {
      schema: {
        operationId: "listEvents",
        tags: ["events"],
        summary: "Events of an organization, newest first by default",
        description:
          "Sorted by event time, then record ID. `data` is left out: read one event for it. Filters combine, and an ID that does not exist matches nothing.",
        params: organizationParams,
        querystring: eventQuery,
        response: { 200: page(listedEvent), default: errorEnvelope },
      },
    },
    (request) =>
      listEvents(
        database,
        cursors,
        currentUser(request).id,
        request.params.organizationId,
        request.query,
      ),
  );

  app.get(
    `${organization}/events/:recordId`,
    {
      schema: {
        operationId: "getEvent",
        tags: ["events"],
        summary: "One event with its data",
        params: organizationParams.extend({ recordId: z.uuid() }),
        response: {
          200: eventDetail,
          default: errorEnvelope,
        },
      },
    },
    async (request, reply) => {
      // Application data, which no cache may keep.
      reply.header("cache-control", "no-store");
      return getEvent(
        database,
        currentUser(request).id,
        request.params.organizationId,
        request.params.recordId,
      );
    },
  );

  app.get(
    `${organization}/correlations`,
    {
      schema: {
        operationId: "listCorrelations",
        tags: ["events"],
        summary: "Correlations of an organization, latest event first",
        description:
          "Summaries are written after ingestion, so they can be behind the events. For a correlation's events, list events with its `correlationId` and `environmentId`, and `order=asc`.",
        params: organizationParams,
        querystring: pageQuery.extend({ environmentId: z.uuid().optional() }),
        response: { 200: page(correlation), default: errorEnvelope },
      },
    },
    (request) =>
      listCorrelations(
        database,
        cursors,
        currentUser(request).id,
        request.params.organizationId,
        request.query,
      ),
  );
}
