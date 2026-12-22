# ADR-0010: The gateway's own JSON tokenizer

- Status: Accepted
- Date: 2026-12-22
- Decision owners: Repository owner
- Related issue/PR: Milestone 2, [task 05b](../planning/milestone-2-event-ingestion.md)
- Amends [ADR-0007](0007-ingestion-architecture-and-delivery.md), section 8: the JSON row.

## Context

ADR-0007 chose the gateway's JSON parsing conditionally: Go's `encoding/json/v2` tokenizer (`jsontext`)
if the pinned Go release shipped it without an experiment flag, otherwise a tokenizer of our own. Either
must meet the JSON rules of [ADR-0006, section 3](0006-event-envelope.md#3-json-rules), which reject a
bad event alone and let the rest of its batch commit.

Go 1.27.5, the pinned release, ships `jsontext` without a flag. It was tested on 2026-12-22 against the
cases those rules name:

| Input | `jsontext` | ADR-0006 requires |
|---|---|---|
| An event nested 10,001 levels deep, followed by a valid event | The whole stream fails: "exceeded max depth" | Only the deep event is rejected, with `INVALID_JSON` |
| A lone surrogate escape, `"\ud800"` | The whole stream fails, unless `AllowInvalidUTF8` is set, which replaces it with U+FFFD | The event is rejected with `INVALID_JSON` at the string |
| A repeated member name | The whole stream fails, unless `AllowDuplicateNames` is set, which accepts it | The event is rejected with `INVALID_JSON` at the object |

So `jsontext` either refuses a whole request for one bad event, or, with its options, loses the
information needed to reject that event. It meets ADR-0006 only with a second pass of our own over the
same bytes.

## Decision drivers

- One bad event never fails its batch (ADR-0006).
- The Go and TypeScript validators give the same status, code and path for every input.
- No dependency, and bounded memory for untrusted input.

## Considered options

### `jsontext` with a pre-scan

Our own pass would check depth, surrogates and repeated names first, then `jsontext` would read the
event. That means two parsers over the same bytes, which must agree on every input, and the rules would be
decided by ours anyway.

### Our own tokenizer (chosen)

A small iterative parser over the raw bytes in the gateway, mirroring `packages/event-schema/src/json.ts`,
which the shared fixtures already hold to ADR-0006.

## Decision

- The gateway parses request bodies with its own tokenizer in `services/ingestion-gateway`, with no
  dependency.
- **What it keeps:** like the TypeScript parser, it keeps each member in order, the exact text of each
  number, the byte span of each value, and whether a string or member name held `\u0000` or a lone
  surrogate escape.
- **What it refuses:** anything that is not JSON, or not valid UTF-8, fails the whole request.
- **Bounded work:**
  - It is iterative, so nesting depth cannot exhaust the stack.
  - It measures each event's span before building anything for it. An event over `INGEST_MAX_EVENT_BYTES`
    is rejected without a tree.
  - It keeps no tree below the depth limit, only syntax checks.
  - The scan that measures an event also counts the values its tree will keep, so the tree is allocated
    once.
  - Checking the rules allocates nothing per value, apart from decoding each escaped member name once.
    Repeated names are found by comparing up to 32 names directly, and above that by sorting the names
    once, rather than with a map.
  - Of an event's top-level members, only the known attributes and the first 11 others are kept, which is
    all the checks read.
  - Writing the canonical form decodes each string once.
  - Validating a 256 KiB event allocated at most 16.7 times its size (18.4 under the race detector),
    measured on 2026-12-22 across twelve shapes that fill it: numbers, empty strings, empty objects, objects
    of 2, 32 and 33 members, one object of many members, arrays 32 deep, objects of 32 escaped names, one
    object of 32 long escaped names, and a rejected event of thousands of top-level members. A test holds
    each shape under 24 times. Small events cost a fixed overhead that is a larger multiple of their
    size, but a request holds at most 100 of them.
  - A request with more elements than `INGEST_MAX_BATCH_EVENTS` keeps no more than that many spans.
- **Held to ADR-0006 by:**
  - the shared fixtures and content-hash vectors in `packages/event-schema`;
  - a differential test that runs the TypeScript and Go validators over the same 6,000 requests and
    compares every result, including whole-request messages. The requests are the shared fixture events,
    mutated by a seeded generator, plus fixed request shapes, validated with four contexts: the fixtures'
    own, with a credential service, with small limits, and with a receipt time between seconds;
  - Go fuzz tests. CI runs only their seed inputs, as `go test` does; longer runs are made by hand
    before a change to the parser, and recorded in its pull request.

## Consequences

### Positive

- The same structure as the TypeScript parser, so the two can be compared line by line.
- Per-event rejection for every rule, with no second pass.
- No dependency to pin or update.

### Negative / trade-offs

- About 400 lines of parsing code to maintain, instead of a standard library package.
- Speed is not tuned. Measuring it belongs to Milestone 8.

### Security and privacy

- Untrusted bytes are parsed by code written for this purpose. The fixtures, the differential test and
  fuzzing are what make that acceptable.
- Memory per event is bounded by about 20 times `INGEST_MAX_EVENT_BYTES`, whatever its depth or width. A
  request's events are validated one after another, so a request needs about that much at a time, plus its
  body. Task 05c bounds how many requests run at once.
- The measurements are of allocation, not of live memory: most of it is short-lived.

### Data and compatibility

None. The envelope's rules do not change.

### Operations and recovery

None.

### Cost

None.

## Validation plan

- The Go validator passes every case in `fixtures/events.json`, `fixtures/requests.json` and
  `fixtures/content-hash.json`.
- The differential test finds no request on which the two validators disagree.
- A recorded fuzz run finds no panic, no tokenizer decision that differs from `encoding/json`, and no
  accepted event whose canonical form differs between two runs.
- An event nested 100,000 levels deep is rejected alone, and the memory tests for deep, wide and
  oversized events, and for each shape above, pass.
- Revisit if a later Go release lets `jsontext` report these cases without failing the stream.
