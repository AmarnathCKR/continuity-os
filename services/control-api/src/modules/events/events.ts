import { type RawBuilder, sql } from "kysely";
import { authorizeRead } from "../../auth/authorization.ts";
import type { TenantDatabase } from "../../database.ts";
import { AppError } from "../../errors.ts";
import {
  type CursorScope,
  type CursorSigner,
  toPage,
} from "../../pagination.ts";
import { parseExactJson } from "./exact-json.ts";
import type { Correlation, EventDetail, ListedEvent } from "./schemas.ts";

export interface EventQuery {
  readonly limit: number;
  readonly cursor?: string | undefined;
  readonly order: "asc" | "desc";
  readonly environmentId?: string | undefined;
  readonly systemId?: string | undefined;
  readonly serviceId?: string | undefined;
  readonly credentialId?: string | undefined;
  readonly type?: string | undefined;
  readonly correlationId?: string | undefined;
  readonly from?: string | undefined;
  readonly to?: string | undefined;
}

/**
 * A position in a list sorted by a time and then a record ID, as `<uuid> <time>`. The time is
 * PostgreSQL's own text, because a JavaScript Date has no microseconds: events within one millisecond
 * would be skipped or repeated.
 */
const position = (
  time: RawBuilder<Date>,
  id: RawBuilder<string>,
): RawBuilder<string> => sql<string>`${id}::text || ' ' || ${time}::text`;

const beyond = (
  time: RawBuilder<Date>,
  id: RawBuilder<string>,
  order: "asc" | "desc",
  last: string,
): RawBuilder<boolean> => {
  const separator = last.indexOf(" ");
  return sql<boolean>`(${time}, ${id}) ${sql.raw(order === "asc" ? ">" : "<")} (${last.slice(separator + 1)}::timestamptz, ${last.slice(0, separator)}::uuid)`;
};

/** One page of rows that each carry their position. The cursor is bound to `scope`. */
async function pageOf<Row extends { position: string }, Item>(
  cursors: CursorSigner,
  scope: CursorScope,
  query: { limit: number; cursor?: string | undefined },
  fetch: (last: string | undefined) => Promise<Row[]>,
  toItem: (row: Row) => Item,
): Promise<{ items: Item[]; nextCursor: string | null }> {
  const last =
    query.cursor === undefined
      ? undefined
      : cursors.decode(scope, query.cursor);
  const { items, nextCursor } = toPage(
    (await fetch(last)).map((row) => ({ id: row.position, row })),
    query.limit,
    (id) => cursors.encode(scope, id),
  );
  return { items: items.map(({ row }) => toItem(row)), nextCursor };
}

/**
 * A stored event as valid CloudEvents 1.0 JSON (ADR-0006, section 9): the stored attributes, `time` as the
 * producer sent it, and the attributes ContinuityOS adds.
 */
const toCloudEvent = (row: {
  id: string;
  envelope: Record<string, unknown>;
  received_at: Date;
  clock_skew: boolean;
}): ListedEvent =>
  // The gateway checked it before storing it, and the response schema checks it again.
  ({
    ...row.envelope,
    cosrecordid: row.id,
    cosreceivedtime: row.received_at.toISOString(),
    cosclockskew: row.clock_skew,
  }) as ListedEvent;

/**
 * Drops the digits after microseconds, as the gateway does when it stores a time. PostgreSQL would round them,
 * and an event's own `time` could then miss that event.
 */
const toMicroseconds = (instant: string) =>
  instant.replace(/(\.\d{6})\d+/, "$1");

const EVENT_TIME = sql.ref<Date>("event_time");
const EVENT_ID = sql.ref<string>("id");

/** Events by event time, then record ID, without `data` (ADR-0008, section 6). */
export function listEvents(
  database: TenantDatabase,
  cursors: CursorSigner,
  userId: string,
  organizationId: string,
  query: EventQuery,
): Promise<{ items: ListedEvent[]; nextCursor: string | null }> {
  // UUIDs in lower case, as PostgreSQL returns them, so a cursor does not depend on their case.
  const filters = {
    environmentId: query.environmentId?.toLowerCase(),
    systemId: query.systemId?.toLowerCase(),
    serviceId: query.serviceId?.toLowerCase(),
    credentialId: query.credentialId?.toLowerCase(),
    type: query.type,
    correlationId: query.correlationId,
    from: query.from && toMicroseconds(query.from),
    to: query.to && toMicroseconds(query.to),
  };
  return pageOf(
    cursors,
    {
      operation: "listEvents",
      owner: organizationId,
      sort: query.order === "asc" ? "time,id" : "-time,-id",
      filters,
    },
    query,
    (last) =>
      authorizeRead(
        database,
        { userId, organizationId, permission: "events:read" },
        (tx) => {
          let rows = tx
            .selectFrom("event_inbox")
            .select(["id", "envelope", "received_at", "clock_skew"])
            .select(position(EVENT_TIME, EVENT_ID).as("position"))
            .where("tenant_id", "=", organizationId)
            .orderBy("event_time", query.order)
            .orderBy("id", query.order)
            .limit(query.limit + 1);
          for (const [column, value] of [
            ["environment_id", filters.environmentId],
            ["system_id", filters.systemId],
            ["service_id", filters.serviceId],
            ["credential_id", filters.credentialId],
            ["type", filters.type],
            ["correlation_id", filters.correlationId],
          ] as const)
            if (value !== undefined) rows = rows.where(column, "=", value);
          // As text, so that microseconds count.
          if (filters.from !== undefined)
            rows = rows.where(
              sql<boolean>`event_time >= ${filters.from}::timestamptz`,
            );
          if (filters.to !== undefined)
            rows = rows.where(
              sql<boolean>`event_time < ${filters.to}::timestamptz`,
            );
          if (last !== undefined)
            rows = rows.where(beyond(EVENT_TIME, EVENT_ID, query.order, last));
          return rows.execute();
        },
      ),
    (row) => toCloudEvent(row),
  );
}

/** One event with its `data` and the credential that accepted it. */
export function getEvent(
  database: TenantDatabase,
  userId: string,
  organizationId: string,
  recordId: string,
): Promise<EventDetail> {
  return authorizeRead(
    database,
    { userId, organizationId, permission: "events:read" },
    async (tx) => {
      const row = await tx
        .selectFrom("event_inbox")
        .select([
          "id",
          "envelope",
          "received_at",
          "clock_skew",
          "credential_id",
        ])
        .select(sql<string>`data::text`.as("data"))
        .where("tenant_id", "=", organizationId)
        .where("id", "=", recordId)
        .executeTakeFirst();
      if (!row) throw new AppError("NOT_FOUND");
      return {
        event: {
          ...toCloudEvent(row),
          data: parseExactJson(row.data),
        } as EventDetail["event"],
        credentialId: row.credential_id,
      };
    },
  );
}

const LAST_EVENT_TIME = sql.ref<Date>("last_event_time");
const LATEST_RECORD_ID = sql.ref<string>("latest_record_id");

/**
 * Correlations by their latest event, newest first. The event worker writes them after ingestion, so they
 * can be behind. One that gets a new event between two pages moves to the top, before the cursor.
 */
export function listCorrelations(
  database: TenantDatabase,
  cursors: CursorSigner,
  userId: string,
  organizationId: string,
  query: {
    limit: number;
    cursor?: string | undefined;
    environmentId?: string | undefined;
  },
): Promise<{ items: Correlation[]; nextCursor: string | null }> {
  const environmentId = query.environmentId?.toLowerCase();
  return pageOf(
    cursors,
    {
      operation: "listCorrelations",
      owner: organizationId,
      sort: "-lastEventTime,-latestRecordId",
      filters: { environmentId },
    },
    query,
    (last) =>
      authorizeRead(
        database,
        { userId, organizationId, permission: "events:read" },
        (tx) => {
          let rows = tx
            .selectFrom("correlation_summaries")
            .select([
              "environment_id",
              "correlation_id",
              "first_event_time",
              "last_event_time",
              "event_count",
              "latest_type",
              "latest_record_id",
            ])
            .select(position(LAST_EVENT_TIME, LATEST_RECORD_ID).as("position"))
            .where("tenant_id", "=", organizationId)
            .orderBy("last_event_time", "desc")
            .orderBy("latest_record_id", "desc")
            .limit(query.limit + 1);
          if (environmentId !== undefined)
            rows = rows.where("environment_id", "=", environmentId);
          if (last !== undefined)
            rows = rows.where(
              beyond(LAST_EVENT_TIME, LATEST_RECORD_ID, "desc", last),
            );
          return rows.execute();
        },
      ),
    (row) => ({
      environmentId: row.environment_id,
      correlationId: row.correlation_id,
      firstEventTime: row.first_event_time.toISOString(),
      lastEventTime: row.last_event_time.toISOString(),
      eventCount: Number(row.event_count),
      latestType: row.latest_type,
      latestRecordId: row.latest_record_id,
    }),
  );
}
