// The canonical form a version's checksum covers (ADR-0013, section 4): RFC 8785, the JSON
// Canonicalization Scheme. Object members are sorted by their names' UTF-16 code units, strings are written
// as JSON.stringify writes them, and there is no whitespace. The normalized contract holds only strings,
// booleans, safe integers, arrays and objects, so RFC 8785's number rules reduce to integer text.
import { createHash } from "node:crypto";

export type Json =
  | string
  | number
  | boolean
  | null
  | readonly Json[]
  | { readonly [name: string]: Json };

function compareUtf16(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/** Serializes a JSON value canonically. Throws on a number that is not a safe integer. */
export function canonicalJson(value: Json): string {
  if (value === null) return "null";
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value))
      throw new TypeError("canonical contract numbers are safe integers");
    return String(value);
  }
  if (Array.isArray(value))
    return `[${(value as readonly Json[]).map(canonicalJson).join(",")}]`;
  const object = value as { readonly [name: string]: Json };
  const names = Object.keys(object).sort(compareUtf16);
  return `{${names.map((name) => `${JSON.stringify(name)}:${canonicalJson(object[name] as Json)}`).join(",")}}`;
}

/** Lowercase hex SHA-256 of the UTF-8 bytes of `canonical`. */
export function checksum(canonical: string): string {
  return createHash("sha256").update(canonical, "utf8").digest("hex");
}
