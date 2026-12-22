import { hasZodFastifySchemaValidationErrors } from "fastify-type-provider-zod";
import { z } from "zod";

/** Low-cardinality error classes for logs and metrics (ADR-0003). */
export type ErrorClass =
  | "validation"
  | "authentication"
  | "authorization"
  | "not_found"
  | "conflict"
  | "dependency"
  | "internal";

interface ErrorDefinition {
  readonly status: number;
  readonly errorClass: ErrorClass;
  readonly message: string;
}

/** Codes are part of the public API: add new ones, never rename or reuse them. */
const ERRORS = {
  VALIDATION_FAILED: {
    status: 400,
    errorClass: "validation",
    message: "The request contains invalid values.",
  },
  MALFORMED_REQUEST: {
    status: 400,
    errorClass: "validation",
    message: "The request could not be read.",
  },
  UNAUTHENTICATED: {
    status: 401,
    errorClass: "authentication",
    message: "A valid access token is required.",
  },
  INVALID_CURSOR: {
    status: 400,
    errorClass: "validation",
    message: "The page cursor is not valid for this request.",
  },
  FORBIDDEN: {
    status: 403,
    errorClass: "authorization",
    message: "Your role does not allow this action.",
  },
  ACCOUNT_DISABLED: {
    status: 403,
    errorClass: "authorization",
    message: "This account is disabled.",
  },
  NOT_FOUND: {
    status: 404,
    errorClass: "not_found",
    message: "The requested resource was not found.",
  },
  INVITATION_INVALID: {
    status: 404,
    errorClass: "not_found",
    message:
      "This invitation is not valid. It may have expired, been used or revoked, or be meant for another email address.",
  },
  ALREADY_MEMBER: {
    status: 409,
    errorClass: "conflict",
    message: "This person already has a membership in the organization.",
  },
  ALREADY_INVITED: {
    status: 409,
    errorClass: "conflict",
    message: "This email address already has a pending invitation.",
  },
  INVITATION_ACCEPTED: {
    status: 409,
    errorClass: "conflict",
    message: "This invitation has already been accepted.",
  },
  LAST_OWNER: {
    status: 409,
    errorClass: "conflict",
    message: "An organization must keep at least one active owner.",
  },
  SLUG_TAKEN: {
    status: 409,
    errorClass: "conflict",
    message: "This slug is already used in the organization.",
  },
  PROJECT_ARCHIVED: {
    status: 409,
    errorClass: "conflict",
    message: "The project is archived. Restore it before adding to it.",
  },
  SYSTEM_ARCHIVED: {
    status: 409,
    errorClass: "conflict",
    message: "The system is archived. Restore it before adding to it.",
  },
  NAME_TAKEN: {
    status: 409,
    errorClass: "conflict",
    message: "This name is already used in the system.",
  },
  SERVICE_LIMIT_REACHED: {
    status: 409,
    errorClass: "conflict",
    message: "The organization has reached its limit of registered services.",
  },
  CREDENTIAL_LIMIT_REACHED: {
    status: 409,
    errorClass: "conflict",
    message:
      "The environment has reached its limit of active agent credentials. Revoke one first.",
  },
  IDEMPOTENCY_KEY_REUSED: {
    status: 409,
    errorClass: "conflict",
    message: "This Idempotency-Key was already used for a different request.",
  },
  CLIENT_TIMEOUT: {
    status: 408,
    errorClass: "validation",
    message: "The request was not received in time.",
  },
  PAYLOAD_TOO_LARGE: {
    status: 413,
    errorClass: "validation",
    message: "The request body is too large.",
  },
  UNSUPPORTED_MEDIA_TYPE: {
    status: 415,
    errorClass: "validation",
    message: "The request content type is not supported.",
  },
  HEADERS_TOO_LARGE: {
    status: 431,
    errorClass: "validation",
    message: "The request headers are too large.",
  },
  INTERNAL_ERROR: {
    status: 500,
    errorClass: "internal",
    message: "An unexpected error occurred.",
  },
  SERVICE_UNAVAILABLE: {
    status: 503,
    errorClass: "dependency",
    message: "The service is temporarily unavailable.",
  },
  PROCESSING_TIMEOUT: {
    status: 503,
    errorClass: "dependency",
    message: "The request took too long to process.",
  },
} as const satisfies Record<string, ErrorDefinition>;

export type ErrorCode = keyof typeof ERRORS;

const errorDetail = z.object({ path: z.string(), code: z.string() });
export type ErrorDetail = z.infer<typeof errorDetail>;

export const errorEnvelope = z
  .object({
    error: z.object({
      code: z.string(),
      message: z.string(),
      requestId: z.string(),
      details: z.array(errorDetail).optional(),
    }),
  })
  .meta({ id: "ErrorEnvelope", description: "Standard error response" });
export type ErrorEnvelope = z.infer<typeof errorEnvelope>;

export class AppError extends Error {
  override name = "AppError";
  readonly code: ErrorCode;
  readonly status: number;
  readonly errorClass: ErrorClass;
  readonly details: readonly ErrorDetail[] | undefined;

  constructor(
    code: ErrorCode,
    options: { details?: readonly ErrorDetail[]; cause?: unknown } = {},
  ) {
    const definition = ERRORS[code];
    super(definition.message, { cause: options.cause });
    this.code = code;
    this.status = definition.status;
    this.errorClass = definition.errorClass;
    this.details = options.details;
  }

  toEnvelope(requestId: string): ErrorEnvelope {
    return {
      error: {
        code: this.code,
        message: this.message,
        requestId,
        ...(this.details && { details: [...this.details] }),
      },
    };
  }
}

const FRAMEWORK_CODES: Readonly<Record<string, ErrorCode>> = {
  FST_ERR_CTP_BODY_TOO_LARGE: "PAYLOAD_TOO_LARGE",
  FST_ERR_CTP_INVALID_MEDIA_TYPE: "UNSUPPORTED_MEDIA_TYPE",
  FST_ERR_HANDLER_TIMEOUT: "PROCESSING_TIMEOUT",
  ERR_HTTP_REQUEST_TIMEOUT: "CLIENT_TIMEOUT",
  HPE_HEADER_OVERFLOW: "HEADERS_TOO_LARGE",
};

function property(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)[key]
    : undefined;
}

/** Anything not explicitly recognized becomes a generic internal error. */
export function toAppError(error: unknown): AppError {
  if (error instanceof AppError) return error;

  if (hasZodFastifySchemaValidationErrors(error)) {
    const source = String(property(error, "validationContext") ?? "request");
    const details = error.validation.map((issue) => ({
      path: `${source}${issue.instancePath.replaceAll("/", ".")}`.replace(
        /\.$/,
        "",
      ),
      code: issue.keyword,
    }));
    return new AppError("VALIDATION_FAILED", { details, cause: error });
  }

  const code = property(error, "code");
  if (typeof code === "string") {
    const known = FRAMEWORK_CODES[code];
    if (known) return new AppError(known, { cause: error });
    const status = Number(property(error, "statusCode"));
    if (code.startsWith("FST_ERR_") && status >= 400 && status < 500) {
      return new AppError("MALFORMED_REQUEST", { cause: error });
    }
  }
  return new AppError("INTERNAL_ERROR", { cause: error });
}
