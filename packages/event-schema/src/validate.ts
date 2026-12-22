// Validates an ingestion request body against ADR-0006. The Go gateway implements the same rules, and
// the fixtures in ../fixtures hold both to the same status, code and path for every case.
//
// Checks run in a fixed order, and the first failure decides the code:
//   1. the element is an object (INVALID_EVENT);
//   2. its size (EVENT_TOO_LARGE);
//   3. the JSON rules, at the first offending value in document order (INVALID_JSON);
//   4. the attributes, in the order checkAttributes reads them: specversion, id, source, type, time,
//      correlationid, data or payload, datacontenttype, subject, dataschema, causationid,
//      traceparent, tracestate, sequence, the four scope attributes, serviceid;
//   5. extensions, in document order.
import { canonicalJson, contentHash } from "./canonical.ts";
import {
  codePointLength,
  formatUtcMicros,
  integerLiteral,
  isAllowedNumber,
  isCanonicalUuid,
  isEventType,
  isPlainText,
  isTraceparent,
  isUriReference,
  parseTime,
} from "./grammar.ts";
import {
  type JsonNode,
  JsonSyntaxError,
  type ObjectNode,
  parseJson,
  type StringNode,
} from "./json.ts";

export type RejectionCode =
  | "INVALID_EVENT"
  | "MISSING_ATTRIBUTE"
  | "INVALID_ATTRIBUTE"
  | "UNSUPPORTED_SPECVERSION"
  | "AMBIGUOUS_DATA"
  | "UNSUPPORTED_DATA"
  | "INVALID_EXTENSION"
  | "INVALID_JSON"
  | "EVENT_TOO_LARGE"
  | "EVENT_TIME_IN_FUTURE"
  | "SCOPE_MISMATCH"
  | "UNKNOWN_SERVICE"
  | "EVENT_ID_CONFLICT";

/** The scope of the agent credential that sent the request (ADR-0008). */
export interface CredentialScope {
  readonly tenantId: string;
  readonly projectId: string;
  readonly systemId: string;
  readonly environmentId: string;
  /** The credential's service, if it is scoped to one. */
  readonly serviceId: string | null;
  /** Services linked to the credential's environment. */
  readonly linkedServiceIds: readonly string[];
}

export interface Limits {
  readonly maxEventBytes: number;
  readonly maxBatchEvents: number;
  readonly maxBatchBytes: number;
  readonly allowedClockSkewSeconds: number;
}

/** The defaults of INGEST_MAX_EVENT_BYTES, INGEST_MAX_BATCH_EVENTS, INGEST_MAX_BATCH_BYTES and
 * INGEST_ALLOWED_CLOCK_SKEW_SECONDS. */
export const DEFAULT_LIMITS: Limits = {
  maxEventBytes: 262_144,
  maxBatchEvents: 100,
  maxBatchBytes: 1_048_576,
  allowedClockSkewSeconds: 300,
};

export interface ValidationContext {
  readonly scope: CredentialScope;
  /** When the gateway received the request. */
  readonly receivedAt: Date;
  readonly limits?: Partial<Limits>;
}

/** What the gateway stores for a valid event, apart from the event itself. */
export interface NormalizedEvent {
  readonly id: string;
  readonly source: string;
  readonly type: string;
  /** `time` in UTC with microseconds. The producer's text is kept in the stored event. */
  readonly time: string;
  readonly clockSkew: boolean;
  readonly sequence: string | null;
  readonly serviceId: string | null;
  /** RFC 8785 serialization of the normalized event, keeping number literals as written. */
  readonly canonical: string;
  /** Lowercase hex SHA-256 of `canonical`. */
  readonly contentHash: string;
}

export type EventResult =
  | {
      readonly index: number;
      readonly status: "valid";
      readonly event: NormalizedEvent;
    }
  | {
      readonly index: number;
      readonly status: "duplicate";
      readonly eventId: string;
      /** The earlier event in the same request with the same identity and content. */
      readonly duplicateOf: number;
    }
  | {
      readonly index: number;
      readonly status: "rejected";
      readonly eventId?: string;
      readonly code: RejectionCode;
      /** JSON Pointer to the attribute at fault, relative to the event. */
      readonly path: string;
    };

export type RequestResult =
  | { readonly ok: true; readonly events: readonly EventResult[] }
  | {
      readonly ok: false;
      readonly status: 400;
      readonly code: "INVALID_REQUEST";
      readonly message: string;
    }
  | {
      readonly ok: false;
      readonly status: 413;
      readonly code: "PAYLOAD_TOO_LARGE";
      readonly message: string;
    };

const SCOPE_ATTRIBUTES = [
  ["tenantid", "tenantId"],
  ["projectid", "projectId"],
  ["systemid", "systemId"],
  ["environmentid", "environmentId"],
] as const;

const KNOWN_ATTRIBUTES = new Set([
  "specversion",
  "id",
  "source",
  "type",
  "time",
  "correlationid",
  "data",
  "payload",
  "data_base64",
  "datacontenttype",
  "subject",
  "dataschema",
  "causationid",
  "traceparent",
  "tracestate",
  "sequence",
  "tenantid",
  "projectid",
  "systemid",
  "environmentid",
  "serviceid",
]);

const RESERVED_EXTENSIONS = new Set([
  "cosrecordid",
  "cosreceivedtime",
  "cosclockskew",
]);
const EXTENSION_NAME = /^[a-z0-9]{1,20}$/;
const MAX_EXTENSIONS = 10;
const MAX_DEPTH = 32;
const MAX_FUTURE_MICROS = 24n * 3600n * 1_000_000n;
const INT32_MAX = 2_147_483_647;

class Rejection {
  readonly code: RejectionCode;
  readonly path: string;
  constructor(code: RejectionCode, path: string) {
    this.code = code;
    this.path = path;
  }
}

/** Escapes one JSON Pointer reference token (RFC 6901). */
function pointerToken(token: string): string {
  return token.replaceAll("~", "~0").replaceAll("/", "~1");
}

/** Validates a whole request body: `{"events": [ ... ]}`. */
export function validateRequest(
  body: Uint8Array,
  context: ValidationContext,
): RequestResult {
  const limits = { ...DEFAULT_LIMITS, ...context.limits };
  for (const [name, value] of Object.entries(limits)) {
    // A NaN limit would disable its check, so configuration mistakes fail loudly instead.
    if (!Number.isSafeInteger(value) || value <= 0) {
      throw new TypeError(`Limit ${name} must be a positive integer`);
    }
  }
  if (Number.isNaN(context.receivedAt.getTime())) {
    throw new TypeError("receivedAt must be a valid date");
  }
  if (body.length > limits.maxBatchBytes) {
    return {
      ok: false,
      status: 413,
      code: "PAYLOAD_TOO_LARGE",
      message: "The request body is too large.",
    };
  }
  let root: JsonNode;
  try {
    // The body object and the events array sit above each event, so nothing deeper than
    // MAX_DEPTH + 1 inside an event needs to be kept: the event is rejected at depth MAX_DEPTH + 1.
    root = parseJson(body, MAX_DEPTH + 3);
  } catch (error) {
    if (!(error instanceof JsonSyntaxError)) throw error;
    return invalidRequest("The request body is not valid JSON.");
  }
  if (root.kind !== "object")
    return invalidRequest("The request body must be a JSON object.");
  const [member, ...others] = root.members;
  if (
    member === undefined ||
    others.length > 0 ||
    member.key.value !== "events"
  ) {
    return invalidRequest(
      'The request body must have exactly one member, "events".',
    );
  }
  const list = member.value;
  if (list.kind !== "array" || list.items.length === 0) {
    return invalidRequest('"events" must be a non-empty array.');
  }
  if (list.items.length > limits.maxBatchEvents) {
    return invalidRequest(
      `"events" may hold at most ${limits.maxBatchEvents} events.`,
    );
  }

  const seen = new Map<string, { index: number; hash: string }>();
  const events = list.items.map((node, index): EventResult => {
    const result = validateEvent(node, index, context, limits);
    if (result.status !== "valid") return result;
    const identity = JSON.stringify([
      result.event.serviceId,
      result.event.source,
      result.event.id,
    ]);
    const first = seen.get(identity);
    if (first === undefined) {
      seen.set(identity, { index, hash: result.event.contentHash });
      return result;
    }
    return first.hash === result.event.contentHash
      ? {
          index,
          status: "duplicate",
          eventId: result.event.id,
          duplicateOf: first.index,
        }
      : {
          index,
          status: "rejected",
          eventId: result.event.id,
          code: "EVENT_ID_CONFLICT",
          path: "/id",
        };
  });
  return { ok: true, events };
}

function invalidRequest(message: string): RequestResult {
  return { ok: false, status: 400, code: "INVALID_REQUEST", message };
}

function validateEvent(
  node: JsonNode,
  index: number,
  context: ValidationContext,
  limits: Limits,
): EventResult {
  let eventId: string | undefined;
  try {
    if (node.kind !== "object") throw new Rejection("INVALID_EVENT", "");
    if (node.end - node.start > limits.maxEventBytes)
      throw new Rejection("EVENT_TOO_LARGE", "");
    checkJsonRules(node);
    const attributes = new Map(
      node.members.map((member) => [member.key.value, member.value]),
    );
    const id = attributes.get("id");
    if (id?.kind === "string" && isPlainText(id.value, 1, 128))
      eventId = id.value;
    const event = checkAttributes(attributes, context, limits);
    return { index, status: "valid", event };
  } catch (error) {
    if (!(error instanceof Rejection)) throw error;
    return {
      index,
      status: "rejected",
      ...(eventId === undefined ? {} : { eventId }),
      code: error.code,
      path: error.path,
    };
  }
}

/** A point in the event: a chain of pointer tokens, built into a path only when a violation is reported. */
type Location = { readonly parent: Location; readonly token: string } | null;

type Visit =
  | {
      node: JsonNode;
      location: Location;
      depth: number;
      /** Below a member name that is not plain: every descendant reports `location`. */
      opaque: boolean;
    }
  | { violation: Location };

/**
 * A member name that may appear in a path. Any other name ends the path at the object holding it, so
 * control, bidi and markup characters, and long names, never reach a response, and a path stays under
 * about 4 KB. ASCII only, so that every implementation measures it the same way.
 */
const PLAIN_MEMBER_NAME = /^[A-Za-z0-9._~/-]{1,64}$/;

function pathOf(location: Location): string {
  const tokens: string[] = [];
  for (let at = location; at !== null; at = at.parent) tokens.push(at.token);
  return tokens
    .reverse()
    .map((token) => `/${token}`)
    .join("");
}

/** ADR-0006, section 3: reports the first offending value in document order. */
function checkJsonRules(event: ObjectNode): void {
  const pending: Visit[] = [
    { node: event, location: null, depth: 1, opaque: false },
  ];
  for (let visit = pending.pop(); visit !== undefined; visit = pending.pop()) {
    if ("violation" in visit)
      throw new Rejection("INVALID_JSON", pathOf(visit.violation));
    const { node, location, depth, opaque } = visit;
    if (
      (node.kind === "object" || node.kind === "array") &&
      (depth > MAX_DEPTH || node.truncated === true)
    ) {
      throw new Rejection("INVALID_JSON", pathOf(location));
    }
    if (node.kind === "string" && (node.hasNul || node.hasLoneSurrogate)) {
      throw new Rejection("INVALID_JSON", pathOf(location));
    }
    if (node.kind === "number" && !isAllowedNumber(node.text)) {
      throw new Rejection("INVALID_JSON", pathOf(location));
    }
    const children: Visit[] = [];
    if (node.kind === "object") {
      const keys = new Set<string>();
      for (const { key, value } of node.members) {
        // A bad or repeated key comes before its own value and every later member. The path names the
        // object, not the key, so that a key Go cannot represent, or one holding NUL, never reaches a
        // response or a log.
        if (key.hasNul || key.hasLoneSurrogate || keys.has(key.value)) {
          children.push({ violation: location });
          break;
        }
        keys.add(key.value);
        const plain = !opaque && PLAIN_MEMBER_NAME.test(key.value);
        children.push({
          node: value,
          location: plain
            ? { parent: location, token: pointerToken(key.value) }
            : location,
          depth: depth + 1,
          opaque: !plain,
        });
      }
    } else if (node.kind === "array") {
      node.items.forEach((item, position) => {
        children.push({
          node: item,
          location: opaque
            ? location
            : { parent: location, token: String(position) },
          depth: depth + 1,
          opaque,
        });
      });
    }
    // Pushed in reverse so that they are visited depth-first in document order.
    for (let position = children.length - 1; position >= 0; position--) {
      pending.push(children[position] as Visit);
    }
  }
}

function checkAttributes(
  attributes: Map<string, JsonNode>,
  context: ValidationContext,
  limits: Limits,
): NormalizedEvent {
  const { scope } = context;
  const text = (
    name: string,
    valid: (value: string) => boolean,
    required: boolean,
  ) => {
    const node = attributes.get(name);
    if (node === undefined) {
      if (required) throw new Rejection("MISSING_ATTRIBUTE", `/${name}`);
      return undefined;
    }
    if (node.kind !== "string" || !valid(node.value)) {
      throw new Rejection("INVALID_ATTRIBUTE", `/${name}`);
    }
    return node.value;
  };
  const plain = (max: number) => (value: string) => isPlainText(value, 1, max);

  const specversion = attributes.get("specversion");
  if (specversion === undefined)
    throw new Rejection("MISSING_ATTRIBUTE", "/specversion");
  if (specversion.kind !== "string")
    throw new Rejection("INVALID_ATTRIBUTE", "/specversion");
  if (specversion.value !== "1.0")
    throw new Rejection("UNSUPPORTED_SPECVERSION", "/specversion");

  const id = text("id", plain(128), true) as string;
  const source = text(
    "source",
    (value) =>
      codePointLength(value) <= 256 && value !== "" && isUriReference(value),
    true,
  ) as string;
  const type = text("type", isEventType, true) as string;

  const timeNode = attributes.get("time");
  if (timeNode === undefined) throw new Rejection("MISSING_ATTRIBUTE", "/time");
  const time =
    timeNode.kind === "string" ? parseTime(timeNode.value) : undefined;
  if (time === undefined) throw new Rejection("INVALID_ATTRIBUTE", "/time");
  const receivedMicros = BigInt(context.receivedAt.getTime()) * 1000n;
  const eventMicros = time.epochMicros;
  if (eventMicros - receivedMicros > MAX_FUTURE_MICROS) {
    throw new Rejection("EVENT_TIME_IN_FUTURE", "/time");
  }
  const skew =
    eventMicros > receivedMicros
      ? eventMicros - receivedMicros
      : receivedMicros - eventMicros;
  const clockSkew = skew > BigInt(limits.allowedClockSkewSeconds) * 1_000_000n;

  text("correlationid", plain(128), true);

  const data = attributes.get("data");
  const payload = attributes.get("payload");
  if (data !== undefined && payload !== undefined)
    throw new Rejection("AMBIGUOUS_DATA", "/data");
  if (attributes.has("data_base64"))
    throw new Rejection("UNSUPPORTED_DATA", "/data_base64");
  const body = data ?? payload;
  const bodyPath = data === undefined ? "/payload" : "/data";
  if (body === undefined) throw new Rejection("MISSING_ATTRIBUTE", "/data");
  if (body.kind !== "object") throw new Rejection("UNSUPPORTED_DATA", bodyPath);
  const contentType = attributes.get("datacontenttype");
  if (contentType !== undefined) {
    if (contentType.kind !== "string")
      throw new Rejection("INVALID_ATTRIBUTE", "/datacontenttype");
    if (contentType.value !== "application/json") {
      throw new Rejection("UNSUPPORTED_DATA", "/datacontenttype");
    }
  }

  text("subject", plain(256), false);
  text(
    "dataschema",
    (value) =>
      codePointLength(value) >= 1 &&
      codePointLength(value) <= 512 &&
      isUriReference(value, true),
    false,
  );
  text("causationid", plain(128), false);
  text("traceparent", isTraceparent, false);
  text("tracestate", plain(512), false);

  let sequence: string | null = null;
  const sequenceNode = attributes.get("sequence");
  if (sequenceNode !== undefined) {
    if (
      sequenceNode.kind === "string" &&
      isPlainText(sequenceNode.value, 1, 128)
    ) {
      sequence = sequenceNode.value;
    } else if (
      sequenceNode.kind === "number" &&
      !sequenceNode.text.startsWith("-")
    ) {
      const value = integerLiteral(sequenceNode.text, 0, INT32_MAX);
      if (value === undefined)
        throw new Rejection("INVALID_ATTRIBUTE", "/sequence");
      sequence = value.toString().padStart(10, "0");
    } else {
      throw new Rejection("INVALID_ATTRIBUTE", "/sequence");
    }
  }

  for (const [name, field] of SCOPE_ATTRIBUTES) {
    const value = text(name, isCanonicalUuid, false);
    if (value !== undefined && value !== scope[field]) {
      throw new Rejection("SCOPE_MISMATCH", `/${name}`);
    }
  }
  const givenServiceId = text("serviceid", isCanonicalUuid, false);
  if (
    givenServiceId !== undefined &&
    scope.serviceId !== null &&
    givenServiceId !== scope.serviceId
  ) {
    throw new Rejection("SCOPE_MISMATCH", "/serviceid");
  }
  // The credential's own service is checked too, in case its link to the environment was removed.
  const serviceId = givenServiceId ?? scope.serviceId;
  if (serviceId !== null && !scope.linkedServiceIds.includes(serviceId)) {
    throw new Rejection("UNKNOWN_SERVICE", "/serviceid");
  }

  let extensions = 0;
  for (const [name, node] of attributes) {
    if (KNOWN_ATTRIBUTES.has(name)) continue;
    extensions++;
    // A name that breaks the naming rule is not repeated in the path, which then names the event.
    if (!EXTENSION_NAME.test(name))
      throw new Rejection("INVALID_EXTENSION", "");
    if (
      extensions > MAX_EXTENSIONS ||
      RESERVED_EXTENSIONS.has(name) ||
      !isExtensionValue(node)
    ) {
      throw new Rejection("INVALID_EXTENSION", `/${name}`);
    }
  }

  const canonical = canonicalJson(
    normalizeForHash(attributes, sequence, serviceId),
  );
  return {
    id,
    source,
    type,
    time: formatUtcMicros(eventMicros),
    clockSkew,
    sequence,
    serviceId,
    canonical,
    contentHash: contentHash(canonical),
  };
}

function isExtensionValue(node: JsonNode): boolean {
  if (node.kind === "boolean") return true;
  if (node.kind === "string") return isPlainText(node.value, 0, 256);
  if (node.kind === "number") {
    return integerLiteral(node.text, -INT32_MAX - 1, INT32_MAX) !== undefined;
  }
  return false;
}

/**
 * The normalized event the content hash covers (ADR-0006, section 5): `payload` renamed to `data`, an
 * integer `sequence` as its padded string, `serviceid` filled in from the credential, and the four
 * scope attributes left out.
 */
function normalizeForHash(
  attributes: Map<string, JsonNode>,
  sequence: string | null,
  serviceId: string | null,
): Map<string, JsonNode> {
  const normalized = new Map<string, JsonNode>();
  for (const [name, node] of attributes) {
    if (SCOPE_ATTRIBUTES.some(([scopeName]) => scopeName === name)) continue;
    if (name === "sequence" || name === "serviceid") continue;
    normalized.set(name === "payload" ? "data" : name, node);
  }
  if (sequence !== null) normalized.set("sequence", syntheticString(sequence));
  if (serviceId !== null)
    normalized.set("serviceid", syntheticString(serviceId));
  return normalized;
}

function syntheticString(value: string): StringNode {
  return {
    kind: "string",
    start: 0,
    end: 0,
    value,
    hasNul: false,
    hasLoneSurrogate: false,
  };
}
