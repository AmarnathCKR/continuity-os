import { randomBytes } from "node:crypto";
import { errorResponse } from "./http.ts";

/**
 * Control API operations the browser may call, as in docs/api/openapi.json without the base path.
 * A unit test fails when this list and that document differ, apart from health checks.
 */
export const ALLOWED_OPERATIONS: readonly string[] = [
  "GET /me",
  "GET /me/organizations",
  "POST /organizations",
  "GET /organizations/{organizationId}",
  "PATCH /organizations/{organizationId}",
  "GET /organizations/{organizationId}/members",
  "PATCH /organizations/{organizationId}/members/{memberId}",
  "GET /organizations/{organizationId}/members/invitations",
  "POST /organizations/{organizationId}/members/invitations",
  "POST /organizations/{organizationId}/members/invitations/{invitationId}/revoke",
  "POST /invitations/accept",
  "GET /organizations/{organizationId}/projects",
  "POST /organizations/{organizationId}/projects",
  "GET /organizations/{organizationId}/projects/{projectId}",
  "PATCH /organizations/{organizationId}/projects/{projectId}",
  "GET /organizations/{organizationId}/systems",
  "POST /organizations/{organizationId}/systems",
  "GET /organizations/{organizationId}/systems/{systemId}",
  "PATCH /organizations/{organizationId}/systems/{systemId}",
  "GET /organizations/{organizationId}/environments",
  "POST /organizations/{organizationId}/environments",
  "GET /organizations/{organizationId}/services",
  "POST /organizations/{organizationId}/services",
  "GET /organizations/{organizationId}/agent-credentials",
  "POST /organizations/{organizationId}/agent-credentials",
  "POST /organizations/{organizationId}/agent-credentials/{credentialId}/revoke",
  "GET /organizations/{organizationId}/events",
  "GET /organizations/{organizationId}/events/{recordId}",
  "GET /organizations/{organizationId}/correlations",
  "GET /organizations/{organizationId}/contracts",
  "POST /organizations/{organizationId}/contracts",
  "POST /organizations/{organizationId}/contracts/validate",
  "GET /organizations/{organizationId}/contracts/{contractId}",
  "GET /organizations/{organizationId}/contracts/{contractId}/versions",
  "GET /organizations/{organizationId}/contracts/{contractId}/versions/{version}",
  "PUT /organizations/{organizationId}/contracts/{contractId}/versions/{version}",
  "POST /organizations/{organizationId}/contracts/{contractId}/publish",
];

const UUID = "[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}";
/** A contract version number: a positive integer of at most 10 digits. Every other parameter is an ID. */
const VERSION = "[1-9][0-9]{0,9}";

const PATTERNS = ALLOWED_OPERATIONS.map((operation) => {
  const [method = "", template = ""] = operation.split(" ");
  return {
    operation,
    method,
    pattern: new RegExp(
      `^${template.replaceAll(/\{(\w+)\}/g, (_match, name: string) => (name === "version" ? VERSION : UUID))}$`,
    ),
  };
});

/** True if the method and path, relative to the API base path, are offered. */
export function isAllowed(method: string, path: string): boolean {
  return operationOf(method, path) !== undefined;
}

const operationOf = (method: string, path: string): string | undefined =>
  PATTERNS.find((item) => item.method === method && item.pattern.test(path))
    ?.operation;

/** Request headers passed on. Cookies, authorization, forwarding and trace headers are not. */
const FORWARDED_REQUEST_HEADERS = [
  "accept",
  "content-type",
  "idempotency-key",
  "x-request-id",
];
const FORWARDED_RESPONSE_HEADERS = [
  "content-type",
  "idempotent-replayed",
  "x-request-id",
];
export const MAX_BODY_BYTES = 64 * 1024;
/**
 * A contract document is at most 64 KiB of UTF-8, which JSON escaping can grow; the control API accepts
 * 512 KiB for these operations (ADR-0013, section 1).
 */
export const MAX_DOCUMENT_BODY_BYTES = 512 * 1024;
const DOCUMENT_OPERATIONS = new Set([
  "POST /organizations/{organizationId}/contracts",
  "POST /organizations/{organizationId}/contracts/validate",
  "PUT /organizations/{organizationId}/contracts/{contractId}/versions/{version}",
]);

/** The largest request body passed on for an allowed method and path. */
export function bodyLimitFor(method: string, path: string): number {
  const operation = operationOf(method, path);
  return operation !== undefined && DOCUMENT_OPERATIONS.has(operation)
    ? MAX_DOCUMENT_BODY_BYTES
    : MAX_BODY_BYTES;
}
/** API responses are paged JSON. Anything larger is refused rather than passed on. */
export const MAX_RESPONSE_BYTES = 1024 * 1024;
/**
 * One event with its data can be larger. The gateway accepts at most 1 MiB (INGEST_MAX_EVENT_BYTES), and
 * PostgreSQL writes numbers without exponents: `1e20,`, 5 bytes, comes back as 22.
 */
export const MAX_EVENT_RESPONSE_BYTES = 5 * 1024 * 1024;
const EVENT_DETAIL = "GET /organizations/{organizationId}/events/{recordId}";

/** Statuses that must not carry a body; `Response` refuses one. */
const NULL_BODY_STATUSES = new Set([101, 103, 204, 205, 304]);

/** A new W3C trace context, because the console server starts its own trace (ADR-0003). */
const newTraceparent = () =>
  `00-${randomBytes(16).toString("hex")}-${randomBytes(8).toString("hex")}-01`;

/**
 * Sends an allowed request to the control API with the session's access token. The caller has
 * already checked the session and, for changes, the CSRF token.
 */
export async function forwardToApi(
  request: Request,
  options: {
    path: string;
    baseUrl: string;
    accessToken: string;
    timeoutMs: number;
  },
): Promise<Response> {
  const headers = new Headers();
  for (const name of FORWARDED_REQUEST_HEADERS) {
    const value = request.headers.get(name);
    if (value !== null) headers.set(name, value);
  }
  headers.set("authorization", `Bearer ${options.accessToken}`);
  headers.set("traceparent", newTraceparent());

  let body: ArrayBuffer | undefined;
  if (request.method !== "GET") {
    const declared = Number(request.headers.get("content-length") ?? "0");
    const limit = bodyLimitFor(request.method, options.path);
    const read =
      declared > limit ? "too-large" : await readLimited(request.body, limit);
    if (read === "too-large")
      return errorResponse(
        413,
        "PAYLOAD_TOO_LARGE",
        "The request body is too large.",
      );
    body = read;
  }

  const search = new URL(request.url).search;
  let upstream: Response;
  let responseBody: ArrayBuffer | "too-large";
  try {
    upstream = await fetch(`${options.baseUrl}${options.path}${search}`, {
      method: request.method,
      headers,
      ...(body !== undefined && { body }),
      redirect: "manual",
      signal: AbortSignal.timeout(options.timeoutMs),
    });
    // Read within the time limit, so that a slow browser cannot receive a cut-off response.
    responseBody = await readLimited(
      upstream.body,
      operationOf(request.method, options.path) === EVENT_DETAIL
        ? MAX_EVENT_RESPONSE_BYTES
        : MAX_RESPONSE_BYTES,
    );
  } catch {
    return errorResponse(
      503,
      "SERVICE_UNAVAILABLE",
      "The service is temporarily unavailable.",
    );
  }
  if (responseBody === "too-large")
    return errorResponse(
      502,
      "BAD_GATEWAY",
      "The service returned an unexpected response.",
    );

  const responseHeaders = new Headers({
    "cache-control": "no-store",
    // Responses are data. Should the API ever return HTML, it cannot run on the console's origin.
    "content-security-policy":
      "default-src 'none'; frame-ancestors 'none'; sandbox",
  });
  for (const name of FORWARDED_RESPONSE_HEADERS) {
    const value = upstream.headers.get(name);
    if (value !== null) responseHeaders.set(name, value);
  }
  return new Response(
    NULL_BODY_STATUSES.has(upstream.status) ? null : responseBody,
    {
      status: upstream.status,
      headers: responseHeaders,
    },
  );
}

/** Reads a whole body, or stops as soon as it exceeds `limit`, whatever Content-Length claims. */
export async function readLimited(
  stream: ReadableStream<Uint8Array> | null,
  limit: number,
): Promise<ArrayBuffer | "too-large"> {
  if (!stream) return new ArrayBuffer(0);
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of stream) {
    size += chunk.byteLength;
    if (size > limit) return "too-large";
    chunks.push(chunk);
  }
  const all = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    all.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return all.buffer;
}
