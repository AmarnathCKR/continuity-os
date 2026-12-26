// The contract format of ADR-0013: parse, check and normalize a document, and compute its checksum.
import { canonicalJson, checksum, type Json } from "./canonical.ts";
import { parseText } from "./document.ts";
import type { Problem } from "./problems.ts";
import { checkDocument } from "./validate.ts";

export { canonicalJson, checksum, type Json } from "./canonical.ts";
export {
  MAX_DEPTH,
  MAX_DOCUMENT_BYTES,
  type Position,
  positionOf,
  positionsIn,
} from "./document.ts";
export { MAX_PROBLEMS, type Problem, type ProblemCode } from "./problems.ts";
export { API_VERSION, KIND, LIMITS } from "./validate.ts";

export type ContractResult =
  | {
      readonly ok: true;
      /** The normalized document (ADR-0013, section 4). */
      readonly normalized: { readonly [name: string]: Json };
      /** Its RFC 8785 serialization. */
      readonly canonical: string;
      /** Lowercase hex SHA-256 of `canonical`: the version's checksum. */
      readonly checksum: string;
    }
  | { readonly ok: false; readonly problems: readonly Problem[] };

/** Parses YAML or JSON contract text, checks it and normalizes it. Never throws for any input string. */
export function parseContract(text: string): ContractResult {
  let parsed: ReturnType<typeof parseText>;
  try {
    parsed = parseText(text);
  } catch (error) {
    // The yaml package recurses over the document. The depth limits make a stack overflow unexpected, but
    // if one happens it is the document's nesting, not a fault to pass on.
    if (error instanceof RangeError)
      return {
        ok: false,
        problems: [{ code: "TOO_DEEP", path: "", line: 1, column: 1 }],
      };
    throw error;
  }
  if (!parsed.ok) return parsed;
  const checked = checkDocument(parsed.root);
  if (!checked.ok) return checked;
  const canonical = canonicalJson(checked.normalized);
  return {
    ok: true,
    normalized: checked.normalized,
    canonical,
    checksum: checksum(canonical),
  };
}
