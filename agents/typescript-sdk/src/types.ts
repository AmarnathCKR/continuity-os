/** One event. ADR-0006, section 2, has the rule for each attribute; the gateway checks them. */
export interface EventInput {
  /** Such as `order.created`. */
  readonly type: string;
  /** Ties together the events of one business operation. Opaque: never personal data. */
  readonly correlationId: string;
  /** A JSON object. Never secrets, payment details or unnecessary personal data. */
  readonly data: object;
  /**
   * Defaults to a new UUIDv7. Set it when the application itself can send the same event again, such as after
   * a restart, so that the event is stored once.
   */
  readonly id?: string | undefined;
  /** When it happened. Defaults to now. Text is sent as it is, so it can have more precision. */
  readonly time?: Date | string | undefined;
  /** Defaults to the client's `source`. */
  readonly source?: string | undefined;
  /** Defaults to the client's `serviceId`. */
  readonly serviceId?: string | undefined;
  /** The ID of the event that caused this one. */
  readonly causationId?: string | undefined;
  readonly subject?: string | undefined;
  readonly dataSchema?: string | undefined;
  readonly sequence?: string | number | undefined;
  readonly traceparent?: string | undefined;
  readonly tracestate?: string | undefined;
  /** Other CloudEvents extensions. They cannot replace an attribute above. */
  readonly extensions?:
    | Readonly<Record<string, string | number | boolean>>
    | undefined;
}

/**
 * Why an event was not delivered:
 * - `buffer_full`, `closed`: refused by the client before it was sent (`closed` also ends what `close` could
 *   not finish);
 * - `not_serializable`, `event_too_large`: it can never be sent;
 * - `network`: no usable answer, after every retry;
 * - `http`: the gateway refused the whole request, after every retry if the status allows one.
 */
export type FailureReason =
  | "buffer_full"
  | "closed"
  | "not_serializable"
  | "event_too_large"
  | "network"
  | "http";

/**
 * What became of one event. `duplicate` is success: the event was stored already, usually by a request whose
 * response was lost.
 *
 * An event that failed with `network`, `http` or `closed` may have been stored: an earlier attempt can have
 * succeeded with its response lost. Send it again only with the same `id`, `time` and content, which is always
 * safe.
 */
export type Outcome =
  | {
      readonly delivered: true;
      readonly status: "accepted" | "duplicate";
      readonly eventId: string;
      readonly recordId: string;
    }
  | {
      readonly delivered: false;
      /** The gateway refused this event. Sending it again unchanged gives the same answer. */
      readonly status: "rejected";
      readonly eventId: string;
      /** A code from ADR-0006, section 7. */
      readonly code: string;
      /** A JSON Pointer to the attribute at fault. */
      readonly path: string;
    }
  | {
      readonly delivered: false;
      readonly status: "failed";
      readonly eventId: string;
      readonly reason: FailureReason;
      /** For `http`: the status, and the gateway's error code and request ID if it sent them. */
      readonly httpStatus?: number;
      readonly code?: string;
      readonly requestId?: string;
    };

export interface ClientOptions {
  /** The gateway's address, such as `http://127.0.0.1:8090`. Only a loopback address may use HTTP. */
  readonly url: string;
  /** The agent token, `cos_agent_…`. Read it from a secret store or the environment. */
  readonly token: string;
  /** The CloudEvents `source` of events that do not set one, such as `/checkout`. */
  readonly source: string;
  readonly serviceId?: string | undefined;
  /** Retries after the first attempt. Defaults to INGEST_MAX_RETRY_ATTEMPTS, or 5. */
  readonly maxRetryAttempts?: number | undefined;
  /** Events held at most, including those being sent. More are refused. Defaults to 1,000. */
  readonly maxBufferedEvents?: number | undefined;
  /** Bytes held at most, as JSON. Defaults to 8 MiB. */
  readonly maxBufferedBytes?: number | undefined;
  /** How long an event waits for others to share its request. Defaults to 100. */
  readonly flushIntervalMs?: number | undefined;
  /** Time for one attempt, including its response. Defaults to 10,000. */
  readonly requestTimeoutMs?: number | undefined;
  /** The first retry waits up to this long, and each later one up to twice as long. Defaults to 500. */
  readonly retryBaseMs?: number | undefined;
  /** The longest wait between attempts, unless the gateway asks for more. Defaults to 30,000. */
  readonly retryMaxMs?: number | undefined;
  /**
   * Called for each event that is not delivered, so events sent without waiting for their outcome do not
   * disappear unnoticed. What it throws, or a promise it returns that rejects, is ignored.
   */
  readonly onUndelivered?:
    | ((outcome: Outcome & { delivered: false }) => void)
    | undefined;
}
