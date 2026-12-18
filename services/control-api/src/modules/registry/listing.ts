import { z } from "zod";
import { authorizeRead } from "../../auth/authorization.ts";
import type { TenantDatabase, Tx } from "../../database.ts";
import { type CursorSigner, pageQuery, toPage } from "../../pagination.ts";

/** Registry lists are ordered by ID, which is UUIDv7 and so the order of creation. */
export const listQuery = pageQuery.extend({
  order: z.enum(["asc", "desc"]).default("desc"),
});

export interface ListQuery {
  readonly limit: number;
  readonly cursor?: string | undefined;
  readonly order: "asc" | "desc";
}

interface Page {
  readonly limit: number;
  readonly order: "asc" | "desc";
  /** The last ID of the previous page. */
  readonly after?: string;
}

/**
 * One page of a registry list for a member with `registry:read`. The cursor is bound to the
 * organization, the order and every filter, so reusing it with any of them changed returns 400.
 */
export async function listPage<T extends { id: string }>(
  database: TenantDatabase,
  cursors: CursorSigner,
  request: {
    userId: string;
    organizationId: string;
    operation: string;
    query: ListQuery;
  },
  filters: Readonly<Record<string, string | undefined>>,
  fetch: (tx: Tx, page: Page) => Promise<T[]>,
): Promise<{ items: T[]; nextCursor: string | null }> {
  const { userId, organizationId, operation, query } = request;
  const scope = {
    operation,
    owner: organizationId,
    sort: query.order === "asc" ? "id" : "-id",
    filters,
  };
  const after =
    query.cursor === undefined
      ? undefined
      : cursors.decode(scope, query.cursor);
  const items = await authorizeRead(
    database,
    { userId, organizationId, permission: "registry:read" },
    (tx) =>
      fetch(tx, {
        limit: query.limit,
        order: query.order,
        ...(after !== undefined && { after }),
      }),
  );
  return toPage(items, query.limit, (id) => cursors.encode(scope, id));
}

/** The names of the fields that a change sets to a new value. Unset fields are left alone. */
export function changedFields<T extends object>(
  current: T,
  wanted: { readonly [K in keyof T]?: unknown },
): string[] {
  return Object.entries(wanted)
    .filter(
      ([field, value]) =>
        value !== undefined &&
        JSON.stringify(value) !== JSON.stringify(current[field as keyof T]),
    )
    .map(([field]) => field);
}
