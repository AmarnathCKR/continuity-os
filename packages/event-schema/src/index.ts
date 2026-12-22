// The public API is the validator alone. The parser and the canonical serializer stay internal: they
// are safe only after validateRequest's checks (duplicate keys, depth, NUL and lone surrogates), and
// the parse tree is not a contract.
export {
  type CredentialScope,
  DEFAULT_LIMITS,
  type EventResult,
  type Limits,
  type NormalizedEvent,
  type RejectionCode,
  type RequestResult,
  type ValidationContext,
  validateRequest,
} from "./validate.ts";
