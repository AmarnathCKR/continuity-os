import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { AppError } from "./errors.ts";

/** Everything a cursor is valid for. A cursor used with any other scope is rejected. */
export interface CursorScope {
  readonly operation: string;
  /** The organization, or the user for lists that span organizations. */
  readonly owner: string;
  readonly sort: string;
  readonly filters?: Readonly<Record<string, string | undefined>>;
}

const payloadSchema = z.strictObject({
  version: z.literal(1),
  scope: z.string(),
  position: z.string(),
});

export const pageQuery = z.strictObject({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  cursor: z.string().max(1_000).optional(),
});

/**
 * Signs page positions so that clients cannot change or reuse them elsewhere. A cursor grants
 * nothing: every page repeats the authorization checks (ADR-0004).
 */
export class CursorSigner {
  readonly #key: string;

  constructor(key: string) {
    this.#key = key;
  }

  encode(scope: CursorScope, position: string): string {
    const payload = Buffer.from(
      JSON.stringify({ version: 1, scope: fingerprint(scope), position }),
    ).toString("base64url");
    return `${payload}.${this.#sign(payload).toString("base64url")}`;
  }

  decode(scope: CursorScope, cursor: string): string {
    const [payload = "", signature = "", ...rest] = cursor.split(".");
    const expected = this.#sign(payload);
    const actual = Buffer.from(signature, "base64url");
    if (
      rest.length > 0 ||
      actual.length !== expected.length ||
      !timingSafeEqual(actual, expected)
    )
      throw new AppError("INVALID_CURSOR");
    const { scope: signedScope, position } = payloadSchema.parse(
      JSON.parse(Buffer.from(payload, "base64url").toString()),
    );
    if (signedScope !== fingerprint(scope))
      throw new AppError("INVALID_CURSOR");
    return position;
  }

  #sign(payload: string): Buffer {
    return createHmac("sha256", this.#key).update(payload).digest();
  }
}

/** Splits rows fetched with `limit + 1` into one page and the cursor for the next. */
export function toPage<T extends { id: string }>(
  rows: readonly T[],
  limit: number,
  encode: (position: string) => string,
): { items: T[]; nextCursor: string | null } {
  const items = rows.slice(0, limit);
  const last = items.at(-1);
  return {
    items,
    nextCursor: rows.length > limit && last ? encode(last.id) : null,
  };
}

function fingerprint({ operation, owner, sort, filters }: CursorScope): string {
  const sortedFilters = Object.entries(filters ?? {})
    .filter(([, value]) => value !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : 1));
  return createHash("sha256")
    .update(JSON.stringify([operation, owner, sort, sortedFilters]))
    .digest("base64url");
}
