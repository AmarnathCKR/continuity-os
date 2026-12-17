import { isSpanContextValid, trace } from "@opentelemetry/api";
import { type FastifyServerOptions, LogController } from "fastify";
import type { Config } from "./config.ts";

/** Every other field is dropped, so new code cannot log sensitive data by accident. */
const ALLOWED_FIELDS: ReadonlySet<string> = new Set([
  "trace_id",
  "span_id",
  "tenant_id",
  "user_id",
  "correlation_id",
  "event_id",
  "http_method",
  "http_route",
  "http_status",
  "duration_ms",
  "error_code",
  "error_class",
  "cause_code",
  "signal",
]);

/**
 * Error messages can contain user input or credentials, so they appear only in local development.
 * Type, code and stack frames are always safe to keep.
 */
function describeError(
  error: unknown,
  includeMessage: boolean,
  depth = 0,
): Record<string, unknown> {
  if (!(error instanceof Error)) return { type: typeof error };
  const code = "code" in error ? error.code : undefined;
  return {
    type: error.name,
    ...(typeof code === "string" && { code }),
    ...(includeMessage && { message: error.message }),
    stack: (error.stack ?? "")
      .split("\n")
      .filter((line) => /^\s+at /.test(line))
      .join("\n"),
    ...(error.cause !== undefined &&
      depth < 3 && {
        cause: describeError(error.cause, includeMessage, depth + 1),
      }),
  };
}

export function createLoggerOptions(
  config: Config,
  stream?: { write(line: string): void },
): NonNullable<Exclude<FastifyServerOptions["logger"], boolean>> {
  const includeMessage = config.APP_ENV === "local";
  return {
    level: config.LOG_LEVEL,
    messageKey: "message",
    base: {
      service: "control-api",
      version: config.APP_VERSION,
      environment: config.APP_ENV,
    },
    timestamp: () => `,"timestamp":"${new Date().toISOString()}"`,
    mixin() {
      const span = trace.getActiveSpan()?.spanContext();
      return span && isSpanContextValid(span)
        ? { trace_id: span.traceId, span_id: span.spanId }
        : {};
    },
    formatters: {
      level: (label) => ({ level: label }),
      log(fields) {
        const safe: Record<string, unknown> = {};
        for (const [key, value] of Object.entries(fields)) {
          if (ALLOWED_FIELDS.has(key)) safe[key] = value;
          else if (key === "err")
            safe.error = describeError(value, includeMessage);
        }
        return safe;
      },
    },
    hooks: {
      // Without an explicit message, the logger would copy the error's own message.
      logMethod(args, method) {
        const [first, second] = args as unknown[];
        if (first instanceof Error) {
          method.apply(this, [
            { err: first },
            typeof second === "string" ? second : "error",
          ]);
        } else if (
          typeof first === "object" &&
          first !== null &&
          second === undefined
        ) {
          method.apply(this, [first, "event"]);
        } else {
          method.apply(this, args);
        }
      },
    },
    ...(stream && { stream }),
  };
}

/** Replaces Fastify's request lines, which include raw URLs, with those in http-telemetry.ts. */
export class SafeLogController extends LogController {
  constructor() {
    super({ disableRequestLogging: true, requestIdLogLabel: "request_id" });
  }

  override headersAlreadySent(
    ...[error, request]: Parameters<LogController["headersAlreadySent"]>
  ): void {
    request.log.warn({ err: error }, "reply was already sent");
  }
}
