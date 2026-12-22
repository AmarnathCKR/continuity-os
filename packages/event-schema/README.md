# event-schema

The contract for events sent to `POST /ingest/v1/events`, as decided in
[ADR-0006](../../docs/adr/0006-event-envelope.md). It holds:

- **JSON Schemas** for the event, the request and the response, and for the sample-commerce event types;
- **a validator in TypeScript** with no runtime dependencies, for the SDK and for tests;
- **shared fixtures** that the TypeScript validator and the Go gateway's validator
  ([`services/ingestion-gateway/internal/envelope`](../../services/ingestion-gateway/internal/envelope))
  must both pass, case by case.

| Path | Contents |
|---|---|
| `schemas/event.v1.json` | One event as a producer sends it |
| `schemas/ingest-request.v1.json`, `schemas/ingest-response.v1.json` | Request and response bodies |
| `schemas/sample-commerce/*.json` | `data` of `order.created`, `payment.captured` and `order.completed`. Published, not enforced |
| `data/format-characters.json` | Unicode format characters (category Cf), with the Unicode version they came from |
| `fixtures/events.json` | One event per case, with the expected status, code and path |
| `fixtures/requests.json` | Whole request bodies |
| `fixtures/content-hash.json` | Hand-written canonical forms and their SHA-256 |
| `fixtures/stream-messages.json` | Stored events and the Kafka message for each. The Go relay must write it and the event worker must read it |
| `src/` | Parser, grammars, validator and canonical serialization |
| `scripts/validate-corpus.ts` | Validates a file of request bodies and prints each result, for the Go differential test |

```sh
corepack pnpm --filter @continuityos/event-schema test
```

## Using the validator

The package runs on Node.js 24 or later. It uses `node:crypto` and a JSON import.

```ts
import { validateRequest } from "@continuityos/event-schema";

const result = validateRequest(bodyBytes, { scope, receivedAt: new Date() });
```

**Whole-request failures:** `result.ok` is false for a request that fails as a whole.
- 413: the body is larger than the limit.
- 400: the body is not valid UTF-8 or JSON, or isn't an object holding exactly one member named `events`
  with 1 to `maxBatchEvents` elements (default 100). The name is matched exactly after unescaping, so `"\u0065vents"` is accepted and
  `"Events"` is not.

**Per-event results:** otherwise each element has a result, in request order.

| Status | Fields |
|---|---|
| `valid` | The normalized values the gateway stores, the canonical form and the content hash |
| `duplicate` | `eventId`, and `duplicateOf`: the index of the earlier event in the same request with the same identity and content |
| `rejected` | `code`, `path` (a JSON Pointer relative to the event), and `eventId` when it could be read |

The validator knows nothing of stored events, so `duplicate` and `EVENT_ID_CONFLICT` here refer only to
events in the same request. The gateway also compares with the database.

Invalid limits (not positive integers) or an invalid `receivedAt` throw a `TypeError`. They are
configuration mistakes, not producer input.

## What the JSON Schemas cannot say

The schemas are for producers and documentation. Their patterns are ECMA-262 regular expressions in
Unicode mode, as JSON Schema 2020-12 specifies. They use `\u{…}` escapes and lookaheads, so engines such as
Python's `re` or Go's RE2 cannot compile them; use an ECMA-262 engine, or the fixtures.

The validators are authoritative and also check:
- real calendar dates, and the UTC year range;
- number literal text (`-0`, `1.0` and `1e2` are integers to JSON Schema);
- the URI-reference structure;
- the JSON rules;
- the limit of 10 extensions;
- the credential's scope.

`src/schemas.test.ts` fails if a schema and the validator disagree on any other fixture.

## Rules for implementers

The Go validator must follow these exactly. The fixtures check them, but the rules come first.

### Order of checks

The first failing check decides the code.

1. **The element is an object.** Otherwise `INVALID_EVENT`, path `""`.
2. **Its size.** The event's bytes in the request body, from its `{` to its `}`, must be at most the event
   size limit. Otherwise `EVENT_TOO_LARGE`, path `""`.
3. **The JSON rules**, at the first offending value found depth-first in document order. A member name
   comes before its own value. The code is `INVALID_JSON`.

   | Violation | Path |
   |---|---|
   | A string with `\u0000` or a lone surrogate escape | The string |
   | A member name with `\u0000` or a lone surrogate escape | **The object holding it** |
   | A member name repeated in its object, compared after unescaping | **The object holding it** |
   | A container deeper than 32, where the event object is depth 1 | The first container at depth 33 |
   | A number literal over 32 characters, or with an exponent outside −20 to 20 | The number. Leading zeros in the exponent are allowed |

   A lone surrogate escape is a high surrogate not followed by `\u` and a low surrogate, or a low surrogate
   on its own.

   **Member names in paths:** a member name is written into a path only if it is 1 to 64 characters from
   `A–Z`, `a–z`, `0–9`, `.`, `_`, `-`, `~` and `/` (escaped as `~0` and `~1`). Any other name ends the path
   at the object holding it, and so does everything below that name. So a path never carries control,
   bidi or markup characters, and it stays under about 4 KB.
4. **The attributes,** in this order: `specversion`, `id`, `source`, `type`, `time` (then the 24-hour
   future bound), `correlationid`, the body, `datacontenttype`, `subject`, `dataschema`, `causationid`,
   `traceparent`, `tracestate`, `sequence`, `tenantid`, `projectid`, `systemid`, `environmentid`,
   `serviceid`.

   Member names are matched exactly, after unescaping.
5. **Extensions,** meaning any other member, in document order.
   - A name that does not match `^[a-z0-9]{1,20}$` gives `INVALID_EXTENSION` with path `""`, so the name
     is never repeated.
   - The 11th extension, a reserved name or a bad value gives `INVALID_EXTENSION` at `/name`.

**Body rules:** a member counts as present whatever its value, including `null`.

| Condition | Code | Path |
|---|---|---|
| Both `data` and `payload` | `AMBIGUOUS_DATA` | `/data` |
| Otherwise, `data_base64` present | `UNSUPPORTED_DATA` | `/data_base64` |
| Otherwise, neither `data` nor `payload` | `MISSING_ATTRIBUTE` | `/data` |
| Otherwise, the body is not an object | `UNSUPPORTED_DATA` | `/data` or `/payload`, whichever was sent |
| `datacontenttype` that is a string other than `application/json` | `UNSUPPORTED_DATA` | `/datacontenttype` |

**Other attributes:**
- **Missing:** a required attribute that is absent is `MISSING_ATTRIBUTE` at `/name`.
- **Wrong value:** any other attribute with the wrong JSON type (including `null`), or a value breaking
  its rule below, is `INVALID_ATTRIBUTE` at `/name`.
- **`specversion`:** a string other than `"1.0"` is `UNSUPPORTED_SPECVERSION`.

**`eventId`** is returned for a rejected event only if step 3 passed and `id` is valid.

**`EVENT_ID_CONFLICT`** has path `/id`.

### Attributes

Lengths count Unicode code points. "Plain" means plain text: no U+0000–U+001F, U+007F–U+009F, U+2028,
U+2029 or character in `data/format-characters.json`. Use that file, not your language's Unicode tables.

| Attribute | Required | Type | Length | Rule |
|---|---|---|---|---|
| `specversion` | yes | string | | `"1.0"` |
| `id` | yes | string | 1–128 | Plain |
| `source` | yes | string | 1–256 | URI-reference, below |
| `type` | yes | string | 1–128 | `[a-z0-9._-]`, at least one `.` (so `.` alone is valid) |
| `time` | yes | string | | Below |
| `correlationid` | yes | string | 1–128 | Plain |
| `data` or `payload` | one of them | object | | |
| `datacontenttype` | | string | | `application/json` exactly |
| `subject` | | string | 1–256 | Plain |
| `dataschema` | | string | 1–512 | URI-reference with a scheme |
| `causationid` | | string | 1–128 | Plain |
| `traceparent` | | string | | `00-` + 32 lowercase hex + `-` + 16 lowercase hex + `-` + 2 lowercase hex; neither ID all zeros |
| `tracestate` | | string | 1–512 | Plain |
| `sequence` | | string or integer | 1–128 | Plain string, or an integer literal `0\|[1-9][0-9]*` up to 2147483647 |
| `tenantid`, `projectid`, `systemid`, `environmentid`, `serviceid` | | string | 36 | Lowercase hyphenated UUID, any version: not braced, not `urn:uuid:`, not without hyphens |
| Extensions | | string, boolean or integer | 0–256 | Plain strings, or integer literals `-?(0\|[1-9][0-9]*)` within signed 32 bits |

**URI-reference** (`isUriReference` in `src/grammar.ts`) checks this structure, not all of RFC 3986.
Don't use a URL library such as Go's `net/url`, which accepts and rejects different inputs.
1. **Characters:** only ASCII unreserved characters, sub-delimiters and `: @ / ? # [ ] %`. Every `%` is
   followed by two hex digits, and there is at most one `#`.
2. **Scheme:** a `:` before the first `/`, `?` or `#` makes the text before it a scheme, which must match
   `[A-Za-z][A-Za-z0-9+.-]*`.
3. **Authority:** after an optional scheme, `//` starts an authority that runs to the next `/`, `?` or
   `#`.
   - It holds at most one `@`, with no `[` or `]` before it.
   - The host is either `[IP literal]` or text without `:`, `[` or `]`. An IP literal is checked by its
     characters only.
   - The host may be followed by `:` and digits only.
4. **Brackets:** `[` and `]` appear nowhere else.

**`time`:**
- **Format:** `YYYY-MM-DDTHH:MM:SS`, an optional fraction of 1 to 9 digits, then `Z` or `±HH:MM`. Uppercase
  `T` and `Z`, and a real date in the proleptic Gregorian calendar.
- **Ranges:** hours 00–23, minutes and seconds 00–59, offset hours 00–23 and offset minutes 00–59.
- **Conversion:** to UTC, dropping digits beyond microseconds without rounding. The result must lie
  between 0001-01-01T00:00:00Z and 9999-12-31T23:59:59.999999Z. There is no year zero, and PostgreSQL
  refuses it, so a year of 0000 in the text is invalid even when its offset makes it 0001 in UTC: the
  stored event keeps the producer's text.
- **Comparisons:** the 24-hour future bound and the skew compare that truncated value with the receipt
  time, also truncated to microseconds. The TypeScript validator takes the receipt time as a `Date`, so it
  has only millisecond precision; the gateway's has microseconds.
  - More than 24 hours ahead is `EVENT_TIME_IN_FUTURE`.
  - More than the allowed skew in either direction sets `clockSkew`.

**Scope:**
- A scope attribute that differs from the credential's scope is `SCOPE_MISMATCH`.
- A `serviceid` other than the credential's own service is `SCOPE_MISMATCH`.
- The effective service (the event's, or else the credential's) must be linked to the environment.
  Otherwise `UNKNOWN_SERVICE` at `/serviceid`.

### Identity and content hash

- **Identity** is (effective service, `source`, `id`) within the credential's tenant and environment. No
  service counts as one value.
- **The hash** covers the event's members except `tenantid`, `projectid`, `systemid` and `environmentid`,
  after these changes:
  - `payload` renamed to `data`;
  - an integer `sequence` replaced by its 10-digit, zero-padded string;
  - `serviceid` set to the credential's service when the event has none.
- **Serialization:** RFC 8785, except that numbers keep their literal text.
  - Members are sorted by the UTF-16 code units of their names at every level, not by UTF-8 bytes.
  - There is no whitespace.
  - **Strings** are escaped exactly like this, and nothing else is escaped:

    | Characters | Written as |
    |---|---|
    | `"` and `\` | `\"` and `\\` |
    | U+0008, U+0009, U+000A, U+000C, U+000D | `\b`, `\t`, `\n`, `\f`, `\r` |
    | Other U+0000–U+001F | `\u00xx`, lowercase hex |
    | Everything else, including U+007F, U+2028, U+2029, `<`, `>`, `&` and non-ASCII | Itself |

    Go's `encoding/json` escapes `<`, `>` and `&` by default, and U+2028 and U+2029 always, even with
    `SetEscapeHTML(false)`, so it cannot be used for this.
- **Hash:** lowercase hex SHA-256 of the UTF-8 bytes.
- **Storing it:** keep the hash, and if needed the canonical text, with the event. PostgreSQL's `jsonb`
  rewrites number literals such as `1E2` and `-0`, so the hash cannot be recomputed from the stored event.

### Implementing safely

- **Build paths lazily:** keep parent links, or a stack of name tokens, and build a path only for the
  violation that is reported, as `checkJsonRules` in `src/validate.ts` does. Copying the parent path into every child is quadratic: one long member name
  over thousands of children would copy gigabytes.
- **Bound the parse tree:** don't keep the tree below the depth limit. The parser in `src/json.ts` checks
  the syntax of deeper containers but keeps only an empty placeholder. Without that, a 1 MiB body nested
  half a million levels deep cost about 150 MB of heap here.
- **Check size as you parse:** measure each event's size, so an oversized event can be rejected without
  further work. The TypeScript validator does not: it keeps each event's tree until the size check. That
  is fine for the SDK and tests, but don't put it on a server path for untrusted, high-volume input.
- **Never log `path`:** it can hold member names a producer sent. Log the code and the event index.
  JSON encoding in the response escapes it.
- **Deep nesting:** a nesting depth over 10,000 must reject only its event. Go's `encoding/json` refuses
  such input outright, so it cannot be used as a first pass.

## Reading the fixtures

- **Exact bytes:** each event case's bytes are its `event` value exactly as it appears in
  `fixtures/events.json`, or its `raw` string. In Go, `json.RawMessage` gives those bytes.
- **What uses `raw`:** cases that need exact text use `raw`. That covers number literals, repeated or
  escaped member names, invisible characters and invalid escapes. `event` values contain only ordinary
  JSON escapes such as `\n` and `\u0007`.
- **Context:** the `context` at the top of `events.json` gives the credential scope, the receipt time and
  the limits. A case's `scope` or `limits` overrides them.
- **Comparing results:**
  - Valid cases compare `time`, `clockSkew`, `sequence` and `serviceId`.
  - Rejected cases compare `code` and `path`, plus `eventId` when the case states it. `null` means
    absent.
  - Request cases compare the keys they state, including `duplicateOf`.

## Format characters

`data/format-characters.json` is generated from the Unicode version of the Node.js that ran
`corepack pnpm --filter @continuityos/event-schema generate:format-characters`, which it records.

Regenerate it only on purpose. In the same change, update the patterns in `schemas/event.v1.json` (a test
compares them with the file) and the Go side: `formatcharacters.go` in the gateway's `envelope` package,
whose test prints the replacement table when the two differ.
