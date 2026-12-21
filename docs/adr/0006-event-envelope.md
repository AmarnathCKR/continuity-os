# ADR-0006: Event envelope

- Status: Accepted
- Date: 2026-12-21
- Decision owners: Repository owner
- Related issue/PR: Milestone 2, [task 01](../planning/milestone-2-event-ingestion.md)

## Context

Milestone 2 accepts events from applications. Section 10 of the specification asks for a
"CloudEvents-inspired" envelope, but its example puts the event body in `payload` and gives `sequence`
as an integer. The roadmap lists this as an issue to resolve before Milestone 2.

The CloudEvents 1.0.2 documents were read on 2026-12-21:

| Topic | What CloudEvents 1.0.2 says |
|---|---|
| Attribute types | Every context attribute, including extensions, is a Boolean, Integer, String, Binary, URI, URI-reference or Timestamp. There is no object type, so an object-valued `payload` attribute is not valid CloudEvents |
| Attribute names | Lowercase ASCII letters and digits only; should not exceed 20 characters |
| Required attributes | `id`, `source`, `specversion` and `type`. `time` is optional |
| Identity | "Producers MUST ensure that `source` + `id` is unique for each distinct event." A duplicate re-send may reuse the `id` |
| Body | In the JSON format, `data` holds a JSON value directly, and `data_base64` holds binary data. They are mutually exclusive |
| `sequence` extension | A non-empty, lexicographically orderable **string** |
| Tracing extension | `traceparent` and `tracestate` as in W3C Trace Context |
| Integer | Signed 32-bit |

PostgreSQL 18.7 was tested on 2026-12-21 for the storage side. Each row is a value a JSON parser might
accept:

| Input stored as `jsonb` | Result |
|---|---|
| A string containing `\u0000` | **Error.** In a batch transaction, one such event would abort every other event |
| A lone surrogate escape, `"\ud800"` | **Error**, for the same reason. Go's standard decoder instead replaces it silently |
| `1e-100000` | **Error:** "value overflows numeric format" |
| `1e100000` (10 bytes of input) | Stored in 22 bytes, but **100,003 characters** when read back as text |
| An object with a duplicate key | Accepted; the last value silently wins |
| A 30-digit integer | Kept exactly |

## Decision drivers

- Events written by standard CloudEvents tools must be readable, and events we emit must be valid CloudEvents.
- Producers written against the specification's example must keep working once their scope fields are
  correct.
- The gateway and PostgreSQL must agree on what an event contains. A value one of them reads differently
  is a way to hide data, corrupt a batch, or multiply its size.
- A retry must be recognizable as a retry; a different event reusing an ID must not be.
- One bad event must not affect the others in its batch.
- The TypeScript and Go validators must give the same answer for every input.

## Considered options

### Body field

- **CloudEvents only (`data`).** Conformant, one name for one thing. Producers following the
  specification's example break.
- **Specification only (`payload`).** Matches the example, but no CloudEvents tool can read our events.
- **Accept both, store and emit `data` (chosen by the repository owner).** Producers can use either name.
  Everything downstream sees only `data`, so the second name costs one rule at the edge.

### Deduplication key

- **(`tenant`, `event id`)**, as in specification section 12.2. Two producers that both number their
  events from 1 would collide.
- **(`tenant`, `environment`, `source`, `id`).** CloudEvents identity per environment. But a credential
  for one service could claim another service's future IDs, making that service's real events conflict.
- **(`tenant`, `environment`, `service`, `source`, `id`) (chosen).** Events from different services, or
  different environments, never suppress each other. Treating fewer things as duplicates is the safe
  direction: the alternative drops events.

### Same identity, different content

- **Report a duplicate.** Simple, but a producer bug that reuses IDs loses data without anyone noticing.
- **Reject the new event with `EVENT_ID_CONFLICT` (chosen).** The stored event is kept, and the producer
  learns about the bug.

## Decision

### 1. Request

- **Route:** `POST /ingest/v1/events`, with `Content-Type: application/json`, optionally with
  `; charset=utf-8`.
- **Encoding:** any `Content-Encoding` other than `identity` is refused.
- **Body:** `{"events": [ ... ]}` holding 1 to `INGEST_MAX_BATCH_EVENTS` (100) events. The wrapper leaves
  room for request-level fields; the CloudEvents batch media type is not accepted in Milestone 2.
- **Non-objects:** an element of `events` that is not a JSON object is rejected alone with
  `INVALID_EVENT`.
- **Schemas:** the request and response schemas live in `packages/event-schema` with the envelope's.

### 2. Attributes

Lengths are counted in Unicode code points. "Plain text" excludes:

- control characters (U+0000–U+001F, U+007F–U+009F);
- format characters (category Cf, which includes bidirectional controls);
- the line and paragraph separators U+2028 and U+2029.

The format characters come from one checked-in list in `packages/event-schema`, generated from a stated
Unicode version, so both validators use the same set.

| Attribute | Rule |
|---|---|
| `specversion` | Required, exactly `"1.0"` |
| `id` | Required plain text, 1–128 characters |
| `source` | Required URI-reference (RFC 3986 grammar, ASCII), 1–256 characters |
| `type` | Required, 1–128 characters of lowercase letters, digits, `.`, `-` and `_`, with at least one `.` |
| `time` | **Required** (the specification requires it; CloudEvents does not). Matches `YYYY-MM-DDTHH:MM:SS`, an optional fraction of 1–9 digits, then `Z` or `±HH:MM`. Uppercase `T` and `Z`, a real calendar date and seconds 00–59 |
| `correlationid` | Required plain text, 1–128 characters |
| `data` or `payload` | Required JSON object. Exactly one of the two |
| `datacontenttype` | Optional; exactly `application/json` |
| `data_base64` | Rejected |
| `subject` | Optional plain text, up to 256 characters |
| `dataschema` | Optional URI (RFC 3986, ASCII), up to 512 characters. Recorded, not enforced, and **never fetched** |
| `causationid` | Optional plain text, up to 128 characters |
| `traceparent`, `tracestate` | Optional. `traceparent` must be a valid W3C version `00` header; `tracestate` plain text up to 512 characters |
| `sequence` | Optional. Plain text of 1–128 characters, or an integer from 0 to 2,147,483,647 |
| `tenantid`, `projectid`, `systemid`, `environmentid` | Optional. Canonical lowercase UUIDs. If present, each must equal the scope of the agent credential ([ADR-0008](0008-agent-credentials-and-ingestion-security.md)) |
| `serviceid` | Optional canonical lowercase UUID. Must be a service of the credential's system that is linked to its environment, and must equal the credential's service if it has one |
| Other extensions | At most 10. Names match `^[a-z0-9]{1,20}$`. Values are plain text up to 256 characters, booleans, or signed 32-bit integers |
| `cosrecordid`, `cosreceivedtime`, `cosclockskew` | Reserved for attributes ContinuityOS adds. Rejected from producers |

Attribute names are matched exactly, so `Data` or `PAYLOAD` is an unknown extension and is rejected by the
name rule.

### 3. JSON rules

These apply to the whole event, including `data`:

| Rule | Reason |
|---|---|
| No `\u0000` in any key or string | PostgreSQL cannot store it |
| No lone surrogate escapes (`\ud800` without its pair) | PostgreSQL rejects them; Go would silently replace them |
| No duplicate keys in any object | The gateway and PostgreSQL would disagree on the value |
| Nesting depth at most 32, counting the event object as depth 1 | Bounds parser work |
| Number literals at most 32 characters, with any exponent between −20 and 20 | PostgreSQL expands exponents when reading, by at most about five times under this rule (`1e20` becomes 21 digits) |
| The event's own bytes in the request body, from its `{` to its `}`, at most `INGEST_MAX_EVENT_BYTES` (256 KiB) | Bounds storage and reads |

A body that is not valid JSON or not valid UTF-8, or that exceeds `INGEST_MAX_BATCH_BYTES` (1 MiB),
fails as a whole request. Every other problem rejects only its own event.

The gateway parses with a strict tokenizer over the raw bytes, so nothing is replaced or matched without
regard to case before these rules run.

### 4. Normalization

Before storage, the gateway:

1. renames `payload` to `data`;
2. converts an integer `sequence` to a 10-digit, zero-padded decimal string, so converted values still sort
   correctly as text;
3. sets `tenantid`, `projectid`, `systemid` and `environmentid` from the credential, and `serviceid` from
   the credential if the event has none;
4. stores `time` as a UTC timestamp with microsecond precision, and keeps the original text in the stored
   envelope.

### 5. Identity, duplicates and conflicts

- **Identity:** (`tenant`, `environment`, `service`, `source`, `id`), enforced by a unique constraint in
  which "no service" counts as one value (`NULLS NOT DISTINCT`).
- **Content hash:** SHA-256 over the normalized event, without `tenantid`, `projectid`, `systemid` and
  `environmentid`.
  - The serialization is RFC 8785 (JSON Canonicalization Scheme), except that numbers keep their original
    literal text, so `1.0` and `1` differ.
  - `time` is hashed as received, and `serviceid` after normalization.
  - Strings are compared after unescaping, with no Unicode normalization.
  - Shared test vectors in `packages/event-schema` hold both validators to this.
- **Duplicates and conflicts:**
  - Same identity and same hash: `duplicate`, returning the stored record's ID.
  - Same identity, different hash: `rejected` with `EVENT_ID_CONFLICT`. The stored event is unchanged.
  - A retry that switches between `payload` and `data` is a duplicate, because the hash is taken after
    normalization.
- **Within one request:** the first event with an identity is processed. A later one with the same
  identity is `duplicate` if its hash matches, and `EVENT_ID_CONFLICT` if not.
- **How long:** duplicates are detected for as long as the event is stored. That is at least
  `INGEST_DEDUP_RETENTION_HOURS` (72), because nothing deletes events before `EVENT_RAW_RETENTION_DAYS` (7).

### 6. Time

`time` is the producer's clock; the gateway records its own receipt time separately.

- If `time` is more than 24 hours after receipt, the event is rejected with `EVENT_TIME_IN_FUTURE`. A
  far-future event would otherwise stay at the top of every list.
- Otherwise, if the two differ by more than `INGEST_ALLOWED_CLOCK_SKEW_SECONDS` (300), the event is
  accepted and flagged (`cosclockskew: true`), never adjusted.

### 7. Rejection codes

Each rejected event carries one code and a JSON Pointer `path`, relative to the event, to the attribute
at fault:

| Code | Cause |
|---|---|
| `INVALID_EVENT` | The element is not a JSON object |
| `MISSING_ATTRIBUTE` | A required attribute is absent |
| `INVALID_ATTRIBUTE` | An attribute breaks its rule in section 2 |
| `UNSUPPORTED_SPECVERSION` | `specversion` is not `"1.0"` |
| `AMBIGUOUS_DATA` | Both `data` and `payload` are present |
| `UNSUPPORTED_DATA` | `data_base64`, another `datacontenttype`, or a body that is not an object |
| `INVALID_EXTENSION` | An extension's name, type or value breaks the rules, there are more than 10, or the name is reserved |
| `INVALID_JSON` | A rule in section 3 other than size |
| `EVENT_TOO_LARGE` | The event exceeds `INGEST_MAX_EVENT_BYTES` |
| `EVENT_TIME_IN_FUTURE` | `time` is more than 24 hours ahead |
| `SCOPE_MISMATCH` | A scope attribute differs from the credential's scope |
| `UNKNOWN_SERVICE` | `serviceid` is not a service linked to the credential's environment |
| `EVENT_ID_CONFLICT` | The identity exists with different content |

Every valid and invalid fixture states the result it expects, including the code, and both validators
must match it.

### 8. Response

`200` with one item per event, in request order:

```json
{
  "requestId": "…",
  "accepted": 1,
  "duplicates": 1,
  "rejected": 1,
  "items": [
    { "index": 0, "eventId": "0194f1a2-…-1001", "status": "accepted", "recordId": "…" },
    { "index": 1, "eventId": "0194f1a2-…-1002", "status": "duplicate", "recordId": "…" },
    { "index": 2, "eventId": "0194f1a2-…-1003", "status": "rejected",
      "code": "AMBIGUOUS_DATA", "path": "/data" }
  ]
}
```

`index` identifies events whose `id` is missing or invalid. Whole-request failures use the standard
error envelope with the status codes in [ADR-0007](0007-ingestion-architecture-and-delivery.md#3-request-handling).

### 9. Events ContinuityOS returns

The control API returns valid CloudEvents 1.0 JSON: `data`, a string `sequence`, and the extensions
`cosrecordid` (the record ID), `cosreceivedtime` (receipt time) and `cosclockskew` (boolean).

The stream carries only the attributes listed in
[ADR-0007, section 5](0007-ingestion-architecture-and-delivery.md#5-relay), with `time` as the stored UTC
value.

## Consequences

### Positive

- Standard CloudEvents producers and consumers work with ContinuityOS.
- Producers written against the specification's example work unchanged if they omit the scope fields or
  set them to their real IDs. The example's `ten_demo` and `env_sandbox` would be rejected.
- A bad event is reported by index, code and path, and never takes down its batch.
- An event the gateway accepts cannot fail or grow without bound in PostgreSQL.

### Negative / trade-offs

- Two input names for the body: one more rule and more test cases at the edge.
- `time`, `correlationid`, plain-text strings and the number rule are stricter than CloudEvents.
- Numbers written differently on retry (`1.0` versus `1`) count as a conflict.
- Very large integers in `data` lose precision in JavaScript clients.
- An event with no service and the same event with a service are two events.

### Security and privacy

- The JSON rules close every difference between the gateway's parser and PostgreSQL found above.
- Scope fields in an event can only confirm the credential's scope, never widen it.
- A credential for one service cannot see, guess or block another service's events through duplicate
  responses.
- `dataschema` and `source` are never fetched, and the console shows them as text, never as links.
- `id`, `source` and `correlationid` travel on the stream. The SDK documentation says they must be opaque
  (no email addresses or customer numbers), like the references in `data`.
- The envelope cannot detect personal data in `data`. The SDK documentation repeats the specification's
  rule: opaque references only, no card numbers, secrets or tokens.

### Data and compatibility

- The envelope is versioned by `specversion` and the `/ingest/v1` route. A breaking change needs a new route.
- Per-type schemas for `data` (EVT-007) are published in `packages/event-schema` but not enforced until a
  later milestone.

### Operations and recovery

- Every rejection has a stable code, logged with the event ID and never with `data`.

### Cost

None. No new service.

## Validation plan

- **Shared fixtures (tasks 02 and 05):** one set of valid and invalid fixtures in `packages/event-schema`,
  each with its expected status and code. The TypeScript and Go validators must both pass it. It covers:
  - every row of the attribute table and every JSON rule;
  - astral characters in length limits, `+05:30` offsets, lowercase `t` and `z`, and second `60`;
  - non-canonical UUIDs;
  - the `payload` alias, both body fields together, and a retry that switches between them;
  - hash test vectors.
- **Batch isolation:** an integration test shows that an event with `\u0000`, a lone surrogate or
  `1e-100000` is rejected alone while the rest of its batch commits.
- **Differential test:** a fuzz test shows that anything the gateway accepts is stored by PostgreSQL, and
  that its stored size is bounded.
- **Revisit** if producers need the CloudEvents batch media type, binary `data`, or larger exponents.
