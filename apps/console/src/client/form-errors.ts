import { ApiError } from "./api.ts";

/** Errors the API reports without a field, mapped to the field they concern. */
const FIELD_OF_CODE: Record<string, string> = {
  SLUG_TAKEN: "slug",
  NAME_TAKEN: "name",
};

/** Plain words for the validation keywords the API reports in `details[].code`. */
const MESSAGE_OF_RULE: Record<string, string> = {
  required: "Enter a value.",
  minLength: "Enter a value.",
  maxLength: "This is too long.",
  pattern: "This contains characters that are not allowed.",
  format: "This is not in the expected format.",
  enum: "Choose one of the offered values.",
  maxItems: "There are too many entries.",
  uniqueItems: "Each entry may appear only once.",
};

/**
 * Messages for each request-body field the API rejected, keyed by field name. The API names fields
 * as `body.name` or `body.tags.0`; problems with the query or path are not about a field.
 */
export function fieldErrors(error: unknown): Record<string, string> {
  if (!(error instanceof ApiError)) return {};
  const result: Record<string, string> = {};
  const field = FIELD_OF_CODE[error.code];
  if (field) result[field] = error.message;
  for (const detail of error.details) {
    const match = /^body\.([^.]+)/.exec(detail.path);
    if (!match?.[1]) continue;
    result[match[1]] ??= MESSAGE_OF_RULE[detail.code] ?? "Check this value.";
  }
  return result;
}

/** Human text for a failed change that is not shown beside a field. */
export function changeFailureMessage(error: unknown): string {
  if (!(error instanceof ApiError))
    return "The change could not be saved. Please try again.";
  if (error.code === "CSRF_CHECK_FAILED")
    return "Your session changed, for example in another tab. Please try again.";
  if (error.forbidden) return "You do not have permission to make this change.";
  return error.message;
}
