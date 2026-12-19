import { expect, test } from "vitest";
import { ApiError } from "./api.ts";
import { changeFailureMessage, fieldErrors } from "./form-errors.ts";

const validation = (details: { path: string; code: string }[]) =>
  new ApiError(400, { code: "VALIDATION_FAILED", message: "m", details });

test("validation details in the API's format reach their fields", () => {
  expect(
    fieldErrors(
      validation([
        { path: "body.name", code: "minLength" },
        { path: "body.tags.0", code: "pattern" },
        { path: "body.tags.3", code: "pattern" },
        { path: "body", code: "additionalProperties" },
        { path: "querystring.limit", code: "maximum" },
      ]),
    ),
  ).toEqual({
    name: "Enter a value.",
    tags: "This contains characters that are not allowed.",
  });
});

test("conflicts without details are shown on the field they concern", () => {
  expect(
    fieldErrors(new ApiError(409, { code: "SLUG_TAKEN", message: "Taken." })),
  ).toEqual({ slug: "Taken." });
  expect(fieldErrors(new Error("x"))).toEqual({});
});

test("a failed CSRF check asks for a retry instead of blaming the user's permissions", () => {
  expect(
    changeFailureMessage(
      new ApiError(403, { code: "CSRF_CHECK_FAILED", message: "m" }),
    ),
  ).toMatch(/Please try again/);
  expect(
    changeFailureMessage(
      new ApiError(403, { code: "FORBIDDEN", message: "m" }),
    ),
  ).toBe("You do not have permission to make this change.");
});
