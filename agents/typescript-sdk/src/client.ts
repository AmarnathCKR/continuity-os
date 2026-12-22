import { setTimeout as sleep } from "node:timers/promises";
import { backoffMs } from "./backoff.ts";
import { type Attempt, post } from "./transport.ts";
import type {
  ClientOptions,
  EventInput,
  FailureReason,
  Outcome,
} from "./types.ts";
import { uuidv7 } from "./uuid.ts";

// The gateway's default limits (ADR-0006, section 3).
const MAX_BATCH_EVENTS = 100;
const MAX_BATCH_BYTES = 1_048_576;
const MAX_EVENT_BYTES = 262_144;
const OPENING = '{"events":[';
const CLOSING = "]}";

/** A gateway that asks for a longer wait than this is treated as down. Its own limits refill in a minute. */
const MAX_RETRY_AFTER_MS = 5 * 60_000;

const TOKEN = /^cos_agent_[A-Za-z0-9_-]{43}$/;

/** An event that is waiting or being sent. Its JSON never changes, so every retry sends the same bytes. */
interface Entry {
  readonly id: string;
  readonly json: string;
  readonly bytes: number;
  readonly settle: (outcome: Outcome) => void;
}

/**
 * Sends events to the ingestion gateway in batches, one request at a time, and retries what may succeed
 * later. It never logs, and no error or outcome holds the token.
 */
export class ContinuityClient {
  // Private fields, so that logging or serializing the client shows none of them.
  readonly #url: URL;
  readonly #token: string;
  readonly #source: string;
  readonly #serviceId: string | undefined;
  readonly #maxRetries: number;
  readonly #maxBufferedEvents: number;
  readonly #maxBufferedBytes: number;
  readonly #flushIntervalMs: number;
  readonly #requestTimeoutMs: number;
  readonly #retryBaseMs: number;
  readonly #retryMaxMs: number;
  readonly #onUndelivered: ClientOptions["onUndelivered"];

  readonly #queue: Entry[] = [];
  /** Outcomes not known yet, for flush. */
  readonly #pending = new Set<Promise<Outcome>>();
  #bufferedEvents = 0;
  #bufferedBytes = 0;
  #timer: NodeJS.Timeout | undefined;
  #sending = false;
  #closed = false;
  /** Aborted when close runs out of time. */
  readonly #stop = new AbortController();

  /** Throws a TypeError for an option that cannot work. Its message never holds the token. */
  constructor(options: ClientOptions) {
    this.#url = endpoint(options.url);
    if (typeof options.token !== "string" || !TOKEN.test(options.token))
      throw new TypeError("token is not an agent token");
    this.#token = options.token;
    if (typeof options.source !== "string" || options.source === "")
      throw new TypeError("source must be a non-empty string");
    this.#source = options.source;
    this.#serviceId = options.serviceId;
    this.#maxRetries = integer(
      "maxRetryAttempts (INGEST_MAX_RETRY_ATTEMPTS)",
      options.maxRetryAttempts ?? process.env.INGEST_MAX_RETRY_ATTEMPTS ?? 5,
      0,
      20,
    );
    const positive = (
      name: keyof ClientOptions,
      fallback: number,
      maximum = 2 ** 31 - 1,
    ) => integer(name, options[name] ?? fallback, 1, maximum);
    this.#maxBufferedEvents = positive("maxBufferedEvents", 1_000);
    this.#maxBufferedBytes = positive("maxBufferedBytes", 8 * 1_048_576);
    this.#flushIntervalMs = positive("flushIntervalMs", 100);
    this.#requestTimeoutMs = positive("requestTimeoutMs", 10_000);
    this.#retryBaseMs = positive("retryBaseMs", 500);
    this.#retryMaxMs = positive("retryMaxMs", 30_000);
    this.#onUndelivered = options.onUndelivered;
  }

  /**
   * Queues an event and resolves with what became of it. It never throws and never rejects, so it is safe not
   * to wait for it. The event is copied at once: changing it later has no effect.
   */
  send(input: EventInput): Promise<Outcome> {
    let id = "";
    const { promise, resolve } = Promise.withResolvers<Outcome>();
    let json: string;
    let bytes: number;
    try {
      id = input.id ?? uuidv7();
      json = this.#serialize(id, input);
      bytes = Buffer.byteLength(json);
    } catch {
      return this.#refuse(id, "not_serializable");
    }
    if (bytes > MAX_EVENT_BYTES) return this.#refuse(id, "event_too_large");
    if (this.#closed) return this.#refuse(id, "closed");
    if (
      this.#bufferedEvents >= this.#maxBufferedEvents ||
      this.#bufferedBytes + bytes > this.#maxBufferedBytes
    )
      return this.#refuse(id, "buffer_full");

    this.#bufferedEvents++;
    this.#bufferedBytes += bytes;
    this.#queue.push({
      id,
      json,
      bytes,
      settle: (outcome) => {
        this.#bufferedEvents--;
        this.#bufferedBytes -= bytes;
        this.#pending.delete(promise);
        this.#report(outcome);
        resolve(outcome);
      },
    });
    this.#pending.add(promise);
    if (this.#queue.length >= MAX_BATCH_EVENTS) this.#start();
    // It keeps the process alive, so events are not lost when the program has nothing else to do.
    else if (!this.#sending)
      this.#timer ??= setTimeout(() => this.#start(), this.#flushIntervalMs);
    return promise;
  }

  /** Sends what is queued now, and resolves once every event sent so far has its outcome. */
  async flush(): Promise<void> {
    this.#start();
    await Promise.all(this.#pending);
  }

  /**
   * Refuses new events and waits for the rest. Those without an outcome after `timeoutMs` fail as `closed`,
   * though one being sent may have been stored. `Infinity` waits for all of them.
   */
  async close({ timeoutMs = 10_000 } = {}): Promise<void> {
    // Checked first: setTimeout would turn a value it cannot use into 1 ms, and drop the events.
    if (timeoutMs !== Number.POSITIVE_INFINITY)
      integer("timeoutMs", timeoutMs, 0, 2 ** 31 - 1);
    this.#closed = true;
    const timer =
      timeoutMs === Number.POSITIVE_INFINITY
        ? undefined
        : setTimeout(() => this.#stop.abort(), timeoutMs);
    await this.flush();
    clearTimeout(timer);
  }

  #start(): void {
    clearTimeout(this.#timer);
    this.#timer = undefined;
    if (!this.#sending && this.#queue.length > 0) void this.#drain();
  }

  /** The only sender. Events queued while it sends share its next request. */
  async #drain(): Promise<void> {
    this.#sending = true;
    while (this.#queue.length > 0) {
      const batch = this.#takeBatch();
      const outcomes = await this.#deliver(batch);
      for (const [index, entry] of batch.entries())
        entry.settle(outcomes(entry.id, index));
    }
    this.#sending = false;
  }

  #takeBatch(): Entry[] {
    let bytes = OPENING.length + CLOSING.length;
    let count = 0;
    for (const entry of this.#queue) {
      // With the comma. The first always fits.
      bytes += entry.bytes + 1;
      if (count === MAX_BATCH_EVENTS || bytes > MAX_BATCH_BYTES) break;
      count++;
    }
    return this.#queue.splice(0, count);
  }

  /** Sends one batch until it has an answer that a retry would not change. */
  async #deliver(
    batch: readonly Entry[],
  ): Promise<(eventId: string, index: number) => Outcome> {
    const body = `${OPENING}${batch.map(({ json }) => json).join(",")}${CLOSING}`;
    const ids = batch.map(({ id }) => id);
    for (let retries = 0; ; retries++) {
      if (this.#stop.signal.aborted) return failed("closed");
      const attempt = await this.#attempt(body, ids);
      if (attempt.kind === "ok") {
        return (eventId, index) => {
          // As many items as events: post checked it.
          const item = attempt.items[index] as (typeof attempt.items)[number];
          return item.status === "rejected"
            ? { delivered: false, eventId, ...item }
            : { delivered: true, eventId, ...item };
        };
      }
      if (this.#stop.signal.aborted) return failed("closed");
      const wait = this.#waitBefore(retries, attempt);
      if (wait === undefined) {
        if (attempt.kind === "network") return failed("network");
        const { status: httpStatus, code, requestId } = attempt;
        return failed("http", {
          httpStatus,
          ...(code !== undefined && { code }),
          ...(requestId !== undefined && { requestId }),
        });
      }
      // Ends early when close runs out of time.
      await sleep(wait, undefined, { signal: this.#stop.signal }).catch(
        () => {},
      );
    }
  }

  async #attempt(body: string, ids: readonly string[]): Promise<Attempt> {
    // One timer for each attempt, cleared with it, so that a finished one does not keep the process alive.
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(), this.#requestTimeoutMs);
    try {
      return await post(
        this.#url,
        this.#token,
        body,
        ids,
        AbortSignal.any([timeout.signal, this.#stop.signal]),
      );
    } finally {
      clearTimeout(timer);
    }
  }

  /** How long to wait before the next retry, or undefined if there is none. */
  #waitBefore(
    retries: number,
    attempt: Exclude<Attempt, { kind: "ok" }>,
  ): number | undefined {
    if (retries >= this.#maxRetries) return undefined;
    const backoff = backoffMs(retries, this.#retryBaseMs, this.#retryMaxMs);
    if (attempt.kind === "network") return backoff;
    const { status, retryAfterMs = 0 } = attempt;
    if (status !== 408 && status !== 429 && status < 500) return undefined;
    if (retryAfterMs > MAX_RETRY_AFTER_MS) return undefined;
    // Never earlier than asked, and the same spread after it.
    return retryAfterMs + backoff;
  }

  #serialize(id: string, input: EventInput): string {
    const { time = new Date() } = input;
    return JSON.stringify({
      // First, so that an extension cannot replace an attribute.
      ...input.extensions,
      // JSON.stringify would call one from the extensions in place of the event.
      toJSON: undefined,
      specversion: "1.0",
      id,
      source: input.source ?? this.#source,
      type: input.type,
      // An invalid Date throws here, rather than becoming null.
      time: typeof time === "string" ? time : time.toISOString(),
      correlationid: input.correlationId,
      causationid: input.causationId,
      subject: input.subject,
      dataschema: input.dataSchema,
      sequence: input.sequence,
      traceparent: input.traceparent,
      tracestate: input.tracestate,
      serviceid: input.serviceId ?? this.#serviceId,
      data: input.data,
    });
  }

  #refuse(eventId: string, reason: FailureReason): Promise<Outcome> {
    const outcome = failed(reason)(eventId);
    this.#report(outcome);
    return Promise.resolve(outcome);
  }

  #report(outcome: Outcome): void {
    if (outcome.delivered) return;
    try {
      // An async callback too: its rejection would otherwise end the process.
      const returned: unknown = this.#onUndelivered?.(outcome);
      Promise.resolve(returned).catch(() => {});
    } catch {
      // The application's callback must not stop delivery.
    }
  }
}

const failed =
  (
    reason: FailureReason,
    details: { httpStatus?: number; code?: string; requestId?: string } = {},
  ) =>
  (eventId: string): Outcome => ({
    delivered: false,
    status: "failed",
    eventId,
    reason,
    ...details,
  });

/** The token is a bearer token, so it may leave this machine only over HTTPS. */
function endpoint(address: string): URL {
  const url = URL.parse(address);
  if (!url || (url.protocol !== "https:" && url.protocol !== "http:"))
    throw new TypeError("url must be an HTTP or HTTPS address");
  if (url.username || url.password || url.search || url.hash)
    throw new TypeError("url must not have credentials, a query or a fragment");
  const loopback =
    url.hostname === "localhost" ||
    url.hostname === "[::1]" ||
    // URL writes every IPv4 form as four decimal numbers.
    /^127\.\d+\.\d+\.\d+$/.test(url.hostname);
  if (url.protocol === "http:" && !loopback)
    throw new TypeError("url must use HTTPS unless it is a loopback address");
  url.pathname = `${url.pathname.replace(/\/+$/, "")}/ingest/v1/events`;
  return url;
}

function integer(
  name: string,
  value: unknown,
  minimum: number,
  maximum: number,
): number {
  const number =
    typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value;
  if (
    typeof number !== "number" ||
    !Number.isInteger(number) ||
    number < minimum ||
    number > maximum
  )
    throw new TypeError(
      `${name} must be an integer from ${minimum} to ${maximum}`,
    );
  return number;
}
