import { createHash } from "node:crypto";
import { sql } from "kysely";
import { z } from "zod";
import type { Tx } from "./database.ts";
import { AppError } from "./errors.ts";

/** Visible ASCII, as recommended for the Idempotency-Key header. */
export const idempotencyHeaders = z.object({
  "idempotency-key": z.string().regex(/^[\x21-\x7e]{1,255}$/),
});

export interface IdempotentRequest {
  readonly key: string;
  /** Names the action, so one key can be used for different actions. */
  readonly operation: string;
  /** Everything that defines the request; another request with the same key is refused. */
  readonly input: unknown;
}

export interface Result<T> {
  readonly status: number;
  readonly body: T;
  /** True when this is the stored response to an earlier request. */
  readonly replayed: boolean;
}

interface Owner {
  readonly userId: string;
  /** Absent for requests made before the organization exists. */
  readonly tenantId?: string;
}

/**
 * Runs a change at most once per key (ADR-0004, section 8). Call it inside the transaction that makes
 * the change, after authorization and after locking the caller's membership. The key and the result
 * commit with the change, so a failed request leaves no key and can be retried.
 *
 * Never put secrets in the result: it is stored and returned again on a replay.
 */
export class Idempotency {
  readonly #retentionHours: number;

  constructor(retentionHours: number) {
    this.#retentionHours = retentionHours;
  }

  async run<T>(
    tx: Tx,
    owner: Owner,
    request: IdempotentRequest,
    work: () => Promise<{ status: number; body: T }>,
  ): Promise<Result<T>> {
    const requestHash = fingerprint(request.operation, request.input);
    const { table, columns, values, matches } = locate(owner, request);

    // A concurrent request with the same key waits here until the first one commits or fails. An
    // expired key is taken over, because the runtime role cannot delete it.
    const { rows: claimed } = await sql`
      INSERT INTO ${table} (${columns}, request_hash, expires_at)
      VALUES (${values}, ${requestHash},
        now() + make_interval(hours => ${this.#retentionHours}))
      ON CONFLICT (${columns}) DO UPDATE SET
        request_hash = excluded.request_hash,
        response_status = NULL,
        response_body = NULL,
        created_at = now(),
        expires_at = excluded.expires_at
      WHERE ${table}.expires_at <= now()
      RETURNING 1`.execute(tx);

    if (claimed.length === 0) {
      const { rows } = await sql<{
        request_hash: string;
        response_status: number | null;
        response_body: unknown;
      }>`
        SELECT request_hash, response_status, response_body
        FROM ${table} WHERE ${matches}`.execute(tx);
      const stored = rows[0];
      if (!stored) throw new Error("An idempotency key disappeared");
      if (stored.request_hash !== requestHash)
        throw new AppError("IDEMPOTENCY_KEY_REUSED");
      if (stored.response_status === null)
        throw new Error("A committed idempotency key has no response");
      return {
        status: stored.response_status,
        body: stored.response_body as T,
        replayed: true,
      };
    }

    const result = await work();
    await sql`
      UPDATE ${table}
      SET response_status = ${result.status},
        response_body = ${JSON.stringify(result.body)}::jsonb
      WHERE ${matches}`.execute(tx);
    return { ...result, replayed: false };
  }
}

/** The key's table and identifying columns. Keys in an organization also belong to it. */
function locate(owner: Owner, request: IdempotentRequest) {
  const key: [string, string][] = [
    ...(owner.tenantId === undefined
      ? []
      : [["tenant_id", owner.tenantId] as [string, string]]),
    ["user_id", owner.userId],
    ["operation", request.operation],
    ["key", request.key],
  ];
  return {
    table: sql.table(
      owner.tenantId === undefined
        ? "user_idempotency_keys"
        : "idempotency_keys",
    ),
    columns: sql.join(key.map(([column]) => sql.ref(column))),
    values: sql.join(key.map(([, value]) => value)),
    matches: sql.join(
      key.map(([column, value]) => sql`${sql.ref(column)} = ${value}`),
      sql` AND `,
    ),
  };
}

/** Equal for equal requests, whatever the order of their fields. */
export function fingerprint(operation: string, input: unknown): string {
  return createHash("sha256")
    .update(JSON.stringify([operation, sortKeys(input)]))
    .digest("base64url");
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, item]) => [key, sortKeys(item)]),
  );
}
