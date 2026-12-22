import http, { type IncomingMessage, type RequestOptions } from "node:http";
import https from "node:https";

/** The gateway's answer for one event of a request. */
export type Item =
  | { status: "accepted" | "duplicate"; recordId: string }
  | { status: "rejected"; code: string; path: string };

/** The result of one attempt. */
export type Attempt =
  | { kind: "ok"; items: Item[] }
  /** No usable answer. The events may or may not be stored, so the same request is sent again. */
  | { kind: "network" }
  | {
      kind: "http";
      status: number;
      code?: string;
      requestId?: string;
      retryAfterMs?: number;
    };

// Everything from a response is checked against these before it reaches an outcome, and so the application's
// logs. A server that echoes the request could otherwise put the token there.
const CODE = /^[A-Z_]{1,64}$/;
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
/** The gateway names only members of these characters, at most 32 levels deep. */
const PATH = /^[A-Za-z0-9._~/-]{0,4500}$/;

/** Never a proxy, whatever the process's settings. Idle connections do not keep the process alive. */
const DIRECT = new http.Agent({ keepAlive: true });

/** Far more than an answer for 100 events needs. */
const MAX_RESPONSE_BYTES = 1 << 20;

/**
 * Sends one request. It never throws, and what it returns holds only checked values from the response, never
 * an underlying error: those can hold the request, and so the token.
 */
export async function post(
  url: URL,
  token: string,
  body: string,
  eventIds: readonly string[],
  signal: AbortSignal,
): Promise<Attempt> {
  try {
    const response = await request(url, token, body, signal);
    const answer = parse(await readLimited(response));
    const status = response.statusCode ?? 0;
    if (status === 200) {
      const items = toItems(answer, eventIds, token);
      // Not the gateway's answer, such as a proxy's page: the outcome is unknown.
      return items ? { kind: "ok", items } : { kind: "network" };
    }
    const error = isObject(answer) ? answer.error : undefined;
    const code = isObject(error) ? matching(error.code, CODE) : undefined;
    const requestId = isObject(error)
      ? matching(error.requestId, UUID)
      : undefined;
    const retryAfterMs = parseRetryAfter(response.headers["retry-after"]);
    return {
      kind: "http",
      status,
      ...(code !== undefined && { code }),
      ...(requestId !== undefined && { requestId }),
      ...(retryAfterMs !== undefined && { retryAfterMs }),
    };
  } catch {
    return { kind: "network" };
  }
}

/**
 * node:http, not fetch: fetch follows the process's proxy settings, so a request to this machine could carry
 * the token to a proxy in plain text. Over HTTPS a proxy sees only encrypted bytes. Neither follows redirects,
 * which could carry the events, or the token, somewhere else.
 */
function request(
  url: URL,
  token: string,
  body: string,
  signal: AbortSignal,
): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    const options: RequestOptions = {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        "content-length": Buffer.byteLength(body),
      },
      signal,
    };
    const outgoing =
      url.protocol === "http:"
        ? http.request(url, { ...options, agent: DIRECT })
        : https.request(url, options);
    outgoing.on("response", resolve);
    // It stays after the response, for a connection that fails while the rest of the body is sent.
    outgoing.on("error", reject);
    outgoing.end(body);
  });
}

async function readLimited(response: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of response as AsyncIterable<Buffer>) {
    size += chunk.byteLength;
    // Leaving the loop closes the connection.
    if (size > MAX_RESPONSE_BYTES) throw new Error("response too large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString();
}

function parse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** One item for each event, in order, or undefined if this is not the answer to this request. */
function toItems(
  answer: unknown,
  eventIds: readonly string[],
  token: string,
): Item[] | undefined {
  const items = isObject(answer) ? answer.items : undefined;
  if (!Array.isArray(items) || items.length !== eventIds.length)
    return undefined;
  const result: Item[] = [];
  for (const [index, item] of items.entries()) {
    if (!isObject(item) || item.index !== index) return undefined;
    // A rejected event's ID is missing if it was not valid.
    if (item.eventId !== undefined && item.eventId !== eventIds[index])
      return undefined;
    const { status, recordId, code, path } = item;
    if (
      (status === "accepted" || status === "duplicate") &&
      matching(recordId, UUID) !== undefined
    )
      result.push({ status, recordId: recordId as string });
    else if (
      status === "rejected" &&
      matching(code, CODE) !== undefined &&
      typeof path === "string"
    )
      result.push({
        status,
        code: code as string,
        // The rejection counts even if its path is not one the gateway writes.
        path: PATH.test(path) && !path.includes(token) ? path : "",
      });
    else return undefined;
  }
  return result;
}

/** Seconds or an HTTP date (RFC 9110), in milliseconds from now. */
export function parseRetryAfter(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  if (/^\d{1,9}$/.test(value)) return Number(value) * 1000;
  const date = Date.parse(value);
  return Number.isNaN(date) ? undefined : Math.max(0, date - Date.now());
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

const matching = (value: unknown, pattern: RegExp): string | undefined =>
  typeof value === "string" && pattern.test(value) ? value : undefined;
