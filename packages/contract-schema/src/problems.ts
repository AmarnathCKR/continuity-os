// Problems found in a contract document (ADR-0013, section 1). A problem names a code, a JSON Pointer into
// the document and a 1-based line and column. It never repeats the document's text, which is untrusted.

export type ProblemCode =
  // The text as a whole
  | "DOCUMENT_TOO_LARGE"
  | "INVALID_STRING"
  | "INVALID_CHARACTER"
  | "YAML_SYNTAX"
  | "MULTIPLE_DOCUMENTS"
  | "DIRECTIVE_NOT_ALLOWED"
  | "ALIAS_NOT_ALLOWED"
  | "TAG_NOT_ALLOWED"
  | "DUPLICATE_KEY"
  | "KEY_NOT_STRING"
  | "TOO_DEEP"
  // Fields
  | "FIELD_REQUIRED"
  | "FIELD_UNKNOWN"
  | "WRONG_TYPE"
  | "INVALID_VALUE"
  | "OUT_OF_RANGE"
  | "DUPLICATE_VALUE"
  | "EVENT_TYPE_NOT_LISTED"
  | "RULE_TYPE_NOT_SUPPORTED";

export interface Problem {
  readonly code: ProblemCode;
  /**
   * JSON Pointer (RFC 6901) to the field; "" is the whole document. A key that is not 1 to 64 letters,
   * digits, dots, underscores or hyphens is written as `*`, so a path never repeats the document's text.
   */
  readonly path: string;
  readonly line: number;
  readonly column: number;
}

/** At most this many problems are reported for one document. */
export const MAX_PROBLEMS = 50;

export function problemAt(
  code: ProblemCode,
  path: string,
  position: { readonly line: number; readonly column: number },
): Problem {
  return { code, path, line: position.line, column: position.column };
}
