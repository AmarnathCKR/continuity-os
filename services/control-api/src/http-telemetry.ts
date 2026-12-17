import {
  type Context,
  context,
  defaultTextMapGetter,
  ROOT_CONTEXT,
  type Span,
  SpanKind,
  SpanStatusCode,
  trace,
} from "@opentelemetry/api";
import { W3CTraceContextPropagator } from "@opentelemetry/core";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { findCurrentUserId } from "./auth/authentication.ts";
import type { AppError } from "./errors.ts";
import type { Telemetry } from "./telemetry.ts";

const KNOWN_METHODS: ReadonlySet<string> = new Set([
  "GET",
  "HEAD",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "OPTIONS",
]);

// Bucket boundaries from the OpenTelemetry HTTP semantic conventions, in seconds.
const DURATION_BUCKETS = [
  0.005, 0.01, 0.025, 0.05, 0.075, 0.1, 0.25, 0.5, 0.75, 1, 2.5, 5, 7.5, 10,
];

interface Observation {
  readonly span: Span;
  readonly context: Context;
  readonly startedAt: number;
  error?: AppError;
}

/** One trace span, one duration measurement and one log line for each request. */
export class HttpTelemetry {
  readonly #telemetry: Telemetry;
  readonly #duration;
  readonly #propagator = new W3CTraceContextPropagator();
  readonly #observations = new WeakMap<FastifyRequest, Observation>();

  constructor(telemetry: Telemetry) {
    this.#telemetry = telemetry;
    this.#duration = telemetry.meter.createHistogram(
      "http.server.request.duration",
      {
        description: "Duration of HTTP server requests",
        unit: "s",
        advice: { explicitBucketBoundaries: DURATION_BUCKETS },
      },
    );
  }

  register(app: FastifyInstance): void {
    app.addHook("onRequest", (request, _reply, done) => {
      context.with(this.start(request), done);
    });
    app.addHook("onResponse", (request, reply, done) => {
      this.finish(request, reply.statusCode);
      done();
    });
    app.addHook("onRequestAbort", (request, done) => {
      this.finish(request, undefined);
      done();
    });
  }

  /** Returns the trace context in which the request must be handled. */
  start(request: FastifyRequest): Context {
    const parent = this.#propagator.extract(
      ROOT_CONTEXT,
      request.headers,
      defaultTextMapGetter,
    );
    const { method, route } = describe(request);
    const span = this.#telemetry.tracer.startSpan(
      route ? `${method} ${route}` : method,
      {
        kind: SpanKind.SERVER,
        attributes: {
          "http.request.method": method,
          "url.scheme": "http",
          ...(route && { "http.route": route }),
        },
      },
      parent,
    );
    const requestContext = trace.setSpan(parent, span);
    this.#observations.set(request, {
      span,
      context: requestContext,
      startedAt: performance.now(),
    });
    return requestContext;
  }

  recordError(request: FastifyRequest, error: AppError): void {
    const observation = this.#observations.get(request);
    if (observation) observation.error = error;
  }

  /** An undefined status means that the client disconnected before receiving a response. */
  finish(request: FastifyRequest, status: number | undefined): void {
    const observation = this.#observations.get(request);
    if (!observation) return;
    this.#observations.delete(request);

    const { span, startedAt, error } = observation;
    const seconds = (performance.now() - startedAt) / 1000;
    const { method, route } = describe(request);
    const errorType =
      status === undefined ? "client_disconnected" : error?.errorClass;
    const outcome = {
      ...(status !== undefined && { "http.response.status_code": status }),
      ...(errorType && { "error.type": errorType }),
    };

    this.#duration.record(
      seconds,
      {
        "http.request.method": method,
        "url.scheme": "http",
        ...(route && { "http.route": route }),
        ...outcome,
      },
      observation.context,
    );
    span.setAttributes(outcome);
    if (status === undefined || status >= 500)
      span.setStatus({ code: SpanStatusCode.ERROR });

    const failed = status !== undefined && status >= 500;
    context.with(observation.context, () => {
      request.log[failed ? "error" : "info"](
        {
          http_method: method,
          http_route: route ?? "unmatched",
          http_status: status,
          // Shows who tried to reach which organization, including when they were refused.
          tenant_id: requestedOrganization(request),
          user_id: findCurrentUserId(request),
          duration_ms: Math.round(seconds * 1_000_000) / 1000,
          error_code: error?.code,
          error_class: errorType,
          // Explains a rejection, such as an expired token, without exposing the reason to clients.
          cause_code: causeCode(error),
          ...(failed && error && { err: error.cause ?? error }),
        },
        status === undefined ? "request aborted" : "request completed",
      );
    });
    span.end();
  }
}

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

function requestedOrganization(request: FastifyRequest): string | undefined {
  const id = (request.params as Record<string, unknown> | undefined)
    ?.organizationId;
  return typeof id === "string" && UUID.test(id) ? id : undefined;
}

function causeCode(error: AppError | undefined): string | undefined {
  const cause = error?.cause;
  return cause instanceof Error &&
    "code" in cause &&
    typeof cause.code === "string"
    ? cause.code
    : undefined;
}

/** Uses the route template, never the raw URL, which can contain identifiers and secrets. */
function describe(request: FastifyRequest): {
  method: string;
  route: string | undefined;
} {
  return {
    method: KNOWN_METHODS.has(request.method) ? request.method : "_OTHER",
    route: request.routeOptions.url,
  };
}
