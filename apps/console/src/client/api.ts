import {
  type ApiErrorBody,
  OPERATIONS,
  type OperationId,
  type operations,
  operationUrl,
  type PathParams,
  type QueryParams,
  type RequestBody,
  type SuccessBody,
} from "@continuityos/api-client";
import { parseExactJson } from "./exact-json.ts";

/** A failed API call. `status` is 0 when no response arrived. */
export class ApiError extends Error {
  override name = "ApiError";
  readonly status: number;
  readonly code: string;
  readonly requestId: string | undefined;
  readonly details: NonNullable<ApiErrorBody["details"]>;

  constructor(status: number, body: Partial<ApiErrorBody>) {
    super(body.message ?? "The request failed.");
    this.status = status;
    this.code = body.code ?? "UNKNOWN_ERROR";
    this.requestId = body.requestId;
    this.details = body.details ?? [];
  }

  /** The session has ended; the user must sign in again. */
  get signedOut(): boolean {
    return this.status === 401;
  }

  /** The caller may not see or do this. */
  get forbidden(): boolean {
    return this.status === 403 && this.code !== "CSRF_CHECK_FAILED";
  }

  get notFound(): boolean {
    return this.status === 404;
  }
}

/** Whether a failed change may have happened all the same: no answer arrived, or only a server's failure. */
export const outcomeUnknown = (error: unknown): boolean =>
  error instanceof ApiError && (error.status === 0 || error.status >= 500);

type Method<Id extends OperationId> = (typeof OPERATIONS)[Id]["method"];
type NeedsIdempotencyKey<Id extends OperationId> =
  operations[Id]["parameters"]["header"] extends { "idempotency-key": string }
    ? true
    : false;

/**
 * What a call to `Id` needs, derived from the OpenAPI document: its path and query parameters and
 * body; the CSRF token for any method but GET (ADR-0005); and an idempotency key wherever the API
 * requires one (ADR-0004). A missing one is a type error, not a refused request.
 */
type Options<Id extends OperationId> = {
  readonly signal?: AbortSignal | undefined;
  /** Keeps numbers that JavaScript would round, for `showJson` alone. */
  readonly exactNumbers?: boolean;
} & ([QueryParams<Id>] extends [never]
  ? { readonly query?: undefined }
  : {
      /** Undefined values are left out of the address. */
      readonly query?: {
        readonly [K in keyof QueryParams<Id>]?: QueryParams<Id>[K] | undefined;
      };
    }) &
  ([PathParams<Id>] extends [never]
    ? { readonly path?: undefined }
    : { readonly path: PathParams<Id> }) &
  ([RequestBody<Id>] extends [never]
    ? { readonly body?: undefined }
    : { readonly body: RequestBody<Id> }) &
  (Method<Id> extends "GET"
    ? { readonly csrfToken?: undefined }
    : { readonly csrfToken: string }) &
  (NeedsIdempotencyKey<Id> extends true
    ? {
        /** Reused when the same change is retried, so it happens once. */
        readonly idempotencyKey: string;
      }
    : { readonly idempotencyKey?: undefined });

/**
 * Calls the control API through the console server, which adds the access token. Requests go only
 * to this origin, and the browser never sees a token.
 */
export async function callApi<Id extends OperationId>(
  id: Id,
  options: Options<Id>,
): Promise<SuccessBody<Id>> {
  const { method } = OPERATIONS[id];
  const headers: Record<string, string> = { accept: "application/json" };
  const init: RequestInit = { method, headers, cache: "no-store" };
  if (options.signal) init.signal = options.signal;
  if (method !== "GET") headers["x-csrf-token"] = options.csrfToken ?? "";
  if (options.idempotencyKey)
    headers["idempotency-key"] = options.idempotencyKey;
  if (options.body !== undefined) {
    headers["content-type"] = "application/json";
    init.body = JSON.stringify(options.body);
  }
  const url = operationUrl(
    id,
    (options.path ?? {}) as Record<string, string>,
    (options.query ?? {}) as Record<string, string | number | undefined>,
  );

  let response: Response;
  try {
    response = await fetch(url, init);
  } catch (error) {
    // Cancelled requests keep their AbortError, so that callers can tell them apart.
    if (options.signal?.aborted) throw error;
    throw new ApiError(0, {
      code: "NETWORK_ERROR",
      message: "The console could not be reached. Check your connection.",
    });
  }
  const body: unknown = await response
    .text()
    .then(options.exactNumbers ? parseExactJson : JSON.parse)
    .catch(() => undefined);
  if (response.ok) return body as SuccessBody<Id>;
  const error =
    typeof body === "object" && body !== null && "error" in body
      ? (body as { error: Partial<ApiErrorBody> }).error
      : {};
  throw new ApiError(response.status, error);
}
