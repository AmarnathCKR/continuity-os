// The serialization the content hash covers (ADR-0006, section 5): RFC 8785, the JSON
// Canonicalization Scheme, except that numbers keep the literal text the producer sent.
//
// - Object members are sorted by their names' UTF-16 code units, as RFC 8785 requires. Sorting by
//   UTF-8 bytes gives a different order once a name has a character above U+FFFF.
// - Strings are written as ECMAScript's JSON.stringify writes them, which is what RFC 8785 specifies:
//   `"` and `\` escaped, U+0008, U+0009, U+000A, U+000C and U+000D as `\b \t \n \f \r`, other
//   characters below U+0020 as lowercase `\u00xx`, everything else as itself.
// - No whitespace.
import { createHash } from "node:crypto";
import type { JsonNode } from "./json.ts";

function compareUtf16(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function writeNode(node: JsonNode): string {
  switch (node.kind) {
    case "object":
      return writeMembers(
        new Map(node.members.map(({ key, value }) => [key.value, value])),
      );
    case "array":
      return `[${node.items.map(writeNode).join(",")}]`;
    case "string":
      return JSON.stringify(node.value);
    case "number":
      return node.text;
    case "boolean":
      return node.value ? "true" : "false";
    case "null":
      return "null";
  }
}

function writeMembers(members: ReadonlyMap<string, JsonNode>): string {
  const names = [...members.keys()].sort(compareUtf16);
  return `{${names.map((name) => `${JSON.stringify(name)}:${writeNode(members.get(name) as JsonNode)}`).join(",")}}`;
}

/** Serializes an event's attributes canonically. */
export function canonicalJson(
  attributes: ReadonlyMap<string, JsonNode>,
): string {
  return writeMembers(attributes);
}

/** Lowercase hex SHA-256 of the UTF-8 bytes of `canonical`. */
export function contentHash(canonical: string): string {
  return createHash("sha256").update(canonical, "utf8").digest("hex");
}
