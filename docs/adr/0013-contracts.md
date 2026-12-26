# ADR-0013: Contracts

- Status: Accepted
- Date: 2026-12-26
- Decision owners: Repository owner
- Related issue/PR: Milestone 3, [task 01](../planning/milestone-3-contract-engine.md)

## Context

A continuity contract states what must stay true for a business process, such as "an order is charged at
most once". Section 9 of the [specification](../../PROJECT_SPEC.md) gives its format and fields, and section
4.4 requires drafts, validation against a published schema, immutable published versions and comparison of
versions (CON-001, CON-002, CON-003 and CON-009).

Contracts are written by people and arrive as text through the control API. They are untrusted input: a
document must never run code, and it must not be able to make the API or the evaluator do unbounded work.

The specification leaves these open:

- which YAML features are allowed;
- how the version in a document relates to the stored versions;
- which rule types the first release supports. Section 4.4 prefers CEL for expressions, but no expression
  rule is needed for the Milestone 3 exit criteria;
- what `maxDuplicatePayments` means. Its default is 0, yet the example contract allows one capture per order.

## Decision drivers

- A published version never changes, and its meaning is the same everywhere it is read.
- Untrusted documents are refused before they cost anything.
- Errors point to the line and field to fix.
- The evaluator, written in Go, reads exactly what the API, written in TypeScript, validated.
- No new runtime and no paid service.

## Considered options

### Rule types

- **Typed rules only (chosen).** `aggregate_count` and `temporal_sequence` cover the exit criteria. Each is
  a fixed algorithm with bounded parameters, so it can be validated completely before publishing.
- **Typed rules plus CEL.** Flexible, but it adds `cel-go` to the evaluator and a CEL checker to the API
  that is not yet at version 1.0, plus a sandbox and its tests. It can be added later without breaking
  documents, because `expression` is reserved.
- **Typed rules plus state transitions.** Useful for order status changes (CON-007), but not needed yet.

### YAML parser

- **[`yaml`](https://www.npmjs.com/package/yaml) 2.9.1 for TypeScript (chosen).** ISC licence, no
  dependencies, released on 2026-09-11. It supports YAML 1.2's core schema, reports line and column, and can
  refuse aliases and repeated keys.
- **`js-yaml`.** Widely used, but it follows YAML 1.1 by default (`yes` and `no` become booleans) and gives
  weaker positions.
- **Parse YAML in Go as well.** Two parsers could disagree. Instead the Go side reads only the normalized
  JSON that the API stored.

## Decision

### 1. Document format

- **Formats:** YAML or JSON, up to **64 KiB**. Both go through the same parser with the same limits.
- **YAML subset:** YAML 1.2's core schema, one document per file. Refused:
  - aliases and anchors;
  - tags other than the core ones;
  - repeated keys, at any depth;
  - nesting deeper than 16 levels.
- **Schema:** a JSON Schema for `apiVersion: continuityos.io/v1alpha1` and
  `kind: BusinessContinuityContract`, published in `packages/contract-schema`. Unknown fields are refused,
  so a typo cannot silently do nothing.
- **Errors:** `422 CONTRACT_VALIDATION_FAILED`, with each problem's code, its path in the document, and its
  line and column. The document's own text is never echoed in a message.

### 2. Fields

These follow section 9.2 of the specification, with these bounds:

| Field | Rule |
|---|---|
| `metadata.name` | Lowercase letters, digits and hyphens, 1 to 63 characters |
| `metadata.displayName`, `metadata.owner` | Up to 120 characters, printable |
| `metadata.labels` | At most 16; keys and values up to 63 characters |
| `spec.eventSources` | 1 to 32 event types, each valid under [ADR-0006](0006-event-envelope.md) |
| `spec.correlation.primaryKey` | `correlationid`, the envelope attribute, which is the only value in `v1alpha1` |
| `spec.correlation.aggregateKey`, `groupBy` | A path into the event's `data`: at most 8 segments of up to 64 characters |
| `spec.correlation.allowedLateness` | 10 s to 10 min; 30 s when omitted |
| `spec.invariants` | 1 to 20, with IDs unique within the version |
| `window`, `within` | 1 s to 24 h |
| `spec.recovery` | Validated and stored. `requireHumanApproval` must be `true` |
| `spec.objectives` | Validated, stored and shown, not evaluated |

- **Paths:** the specification writes `payload.orderId`. Both `payload.` and `data.` are accepted and stored
  as `data.`, the envelope's name for the same field ([ADR-0006](0006-event-envelope.md)).
- **Durations:** a whole number and a unit, `ms`, `s`, `m` or `h`, stored as milliseconds.
- **The allowed lateness** is how long after a deadline an event may still be received and count as on
  time ([ADR-0014](0014-contract-evaluation.md), section 6).

### 3. Rule types

| Type | Parameters | Meaning |
|---|---|---|
| `aggregate_count` | `eventType`, `groupBy` (default: the aggregate key), `operator`, `threshold` (0 to 1,000), `window` | No period of `window` holds more matching events per key than the threshold allows |
| `temporal_sequence` | `startsWhen.eventType`, `mustReachOneOf` (1 to 8 types), `within` | Every start event is followed, for the same aggregate key, by one of the end events within `within` |

- **Operators:** `less_than_or_equal` and `less_than`. A lower bound, such as "at least one", would make an
  absent event a violation of a count rule, and is not offered yet.
- **Event types:** every type a rule names must be listed in `spec.eventSources`.
- **Reserved:** `expression` and `state_transition` are refused with `RULE_TYPE_NOT_SUPPORTED`, so a document
  written for a later release fails clearly instead of being half understood.

### 4. Normalization and checksum

- The stored form is JSON: paths as `data.…`, durations in milliseconds, defaults filled in, and keys in
  the order of [RFC 8785](https://www.rfc-editor.org/rfc/rfc8785) (JSON canonicalization).
- **Checksum:** the SHA-256 of that canonical form. Two documents that differ only in comments, spacing or
  key order have the same checksum.
- The author's text is kept as well, so the editor shows it as written.
- Shared fixtures give documents and their normalized form. The Go evaluator decodes the normalized form
  and is tested on the same fixtures.

### 5. Identity and versions

- **Identity:** a contract is its project and `metadata.name`, unique within the organization's project.
  Its target cannot change between versions: a different target is a different contract.
- **Version numbers** are assigned by the server: 1, 2, 3 and so on. A document's `metadata.version` must
  equal the version it is saved as, so the number in a file always matches the stored version.
- **Drafts:** at most one draft per contract. Saving a draft needs its current revision number, so two
  editors cannot overwrite each other unnoticed (specification section 11.5). Each save is audited.
- **Publishing** names the checksum that the publisher reviewed. If the draft has changed since, the answer
  is `409` and nothing is published, so nobody can publish rules they have not seen. Publishing validates
  the document again, resolves the target, freezes the version and writes an audit record with the
  checksum, the draft's last author and the publisher. A trigger refuses any change to a published version.
- **Publishing again** a version that is already published changes nothing and returns it.
- **In force:** the latest published version, from its effective time, 10 s after publishing
  ([ADR-0014](0014-contract-evaluation.md), section 3). Earlier versions stay readable.
- **Comparison** (CON-009): rules are matched by ID and reported as added, removed or changed, with the
  changed fields of each.

### 6. Targets

- `project`, `system` and `environment` are registered names, looked up in the publisher's organization
  only. Publishing resolves them to IDs and stores the IDs. An unknown name gives `422` with its field,
  whether or not another organization uses it.
- As section 9.2 of the specification says, the environment must be of kind `sandbox`, `development` (the
  specification's "local") or `test`. `staging` is refused with `TARGET_NOT_ALLOWED`.
- `process` is a name with no registry, up to 63 characters.

### 7. `maxDuplicatePayments`

It counts successful captures **beyond the first** for one order, so 0, the default, means at most one
capture. This matches the example rule `payment-at-most-once` (`threshold: 1`). Objectives are not
evaluated in this milestone; the meaning is fixed now so that it does not change later.

### 8. Limits

- `TENANT_MAX_ACTIVE_CONTRACTS` (100) contracts with a published version per organization, counted under
  the organization's lock.
- At most 100 versions per contract.
- An event type may appear in at most 20 rules of an organization's current versions, checked when
  publishing, so that one event causes bounded work ([ADR-0014](0014-contract-evaluation.md)).

### 9. Differences from the specification

The architecture page's table of differences records these:

- **`maxDuplicatePayments`:** section 9.2 calls it the "maximum accepted successful captures per order". It
  counts captures beyond the first instead (section 7), so that its default of 0 agrees with the example rule.
- **The example contract** of section 9.1 is refused as written, because `inventory-not-oversold` is an
  `expression` rule. The sample contract (task 09) leaves it out.
- **Expressions:** section 25 asks for "CEL or an approved expression evaluator". The repository owner chose
  typed rules for this milestone on 2026-12-26; CEL needs its own ADR.

## Consequences

### Positive

- A published contract means the same thing in the API, the evaluator and the console, and its checksum
  proves it.
- Hostile documents are refused by size, depth and features before any work.
- CEL and state-transition rules can be added later without changing existing documents.

### Negative / trade-offs

- Rules that need an expression, such as inventory not being oversold, cannot be written yet.
- `metadata.version` must be kept in step by the author; the API says which number it expects.
- A contract cannot move to another environment; a new contract must be created.

### Security and privacy

- Documents run no code, and the parser refuses the YAML features used for resource attacks.
- Contract text is untrusted: the console shows it as text, and error messages never repeat it.
- Documents hold no secrets or personal data. Labels and names are bounded and printable.

### Data and compatibility

- `apiVersion` versions the format. A breaking change needs a new `apiVersion` and an ADR.
- Published versions are immutable, so results always refer to the rules that produced them.

### Operations and recovery

- No new service. Validation runs in the control API.

### Cost

One new open-source library. No change to the zero-spend policy.

## Validation plan

- Fixtures for every schema rule, every limit, every refused YAML feature and both reserved types, each with
  its expected code, path, line and column.
- The same normalized fixtures pass in TypeScript and Go.
- The parser refuses aliases before building any object, and a 64 KiB run of nested `[` without exhausting
  the stack.
- Database tests show that the application's role cannot change a published version, and that publishing
  twice changes nothing.
- API tests cover:
  - the revision check, and a draft changed after review, which gives `409` on publishing;
  - the target rules, including another organization's names;
  - the limits on contracts, versions and rules per event type.
