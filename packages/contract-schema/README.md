# contract-schema

The format of continuity contracts, as decided in [ADR-0013](../../docs/adr/0013-contracts.md). It holds:

- **JSON Schemas** for a contract as an author writes it, and for the normalized form that is stored;
- **a parser and validator in TypeScript**, for the control API and the console;
- **shared fixtures:** documents with their expected problems, or with their normalized form and checksum. The
  Go evaluator decodes the same normalized forms (Milestone 3, task 05).

| Path | Contents |
|---|---|
| `schemas/contract.v1alpha1.json` | A contract as written, in YAML or JSON |
| `schemas/contract-normalized.v1alpha1.json` | The stored form, which the evaluator reads |
| `fixtures/order-checkout.contract.yaml` | The specification's example contract, without its expression rule |
| `fixtures/documents.json` | Valid and refused documents, each with its expected result |
| `src/` | Parser, validator, normalization and canonical serialization |

```sh
corepack pnpm --filter @continuityos/contract-schema test
```

## Using it

```ts
import { parseContract } from "@continuityos/contract-schema";

const result = parseContract(text);
if (result.ok) store(result.normalized, result.checksum);
else refuse(422, "CONTRACT_VALIDATION_FAILED", result.problems);
```

`parseContract` never throws for any input string. It returns either:

- `ok: true`, with `normalized`, its RFC 8785 serialization `canonical`, and `checksum`, the lowercase hex
  SHA-256 of `canonical`; or
- `ok: false`, with up to 50 `problems`. Each has a `code`, a JSON Pointer `path`, and a 1-based `line` and
  `column`.

Problems never quote the document, which is untrusted:

- A key appears in a path only if it is 1 to 64 letters, digits, dots, underscores or hyphens. Any other key is
  written as `*`, so a path cannot carry line breaks, markup, bidirectional controls or long text.
- Problems about the text as a whole, such as an alias, a tag or a directive, have an empty path. Their line and
  column point at the value or line concerned.
- Problems about one map or value, such as a repeated key or a key that is not a string, name that map's path.

## What is refused while reading

The parser accepts YAML 1.2 under its core schema, so JSON is read by the same code with the same limits.

| Code | Cause |
|---|---|
| `DOCUMENT_TOO_LARGE` | More than 64 KiB of UTF-8 |
| `INVALID_CHARACTER` | Anywhere, including comments: a control character other than tab, line feed and carriage return, a format character such as a bidirectional override, U+2028, U+2029, U+FFFE or U+FFFF, or a byte order mark that is not first. The author's text is stored and shown to the publisher, so it must look like what was parsed |
| `YAML_SYNTAX`, `MULTIPLE_DOCUMENTS` | Not one well-formed YAML document |
| `DIRECTIVE_NOT_ALLOWED` | Any directive, such as `%YAML`, `%TAG` or an unknown one |
| `ALIAS_NOT_ALLOWED` | An alias or an anchor |
| `TAG_NOT_ALLOWED` | A tag outside the core schema, such as `!custom` or `!!binary` |
| `DUPLICATE_KEY` | A key repeated in one map, at any depth |
| `KEY_NOT_STRING` | A key that is a number, a list or a map |
| `TOO_DEEP` | More than 16 levels of nesting |
| `INVALID_STRING` | A lone surrogate, in the text or from an escape such as `"\uD800"` |

These checks run on the parse tree before anything is converted to JavaScript values, and each takes time in
proportion to the document's size. Repeated keys are found with a set, because the yaml package's own check
compares each key with every earlier one. A merge key (`<<`) is an ordinary key, and so an unknown field.

## What is refused while checking

| Code | Cause |
|---|---|
| `FIELD_REQUIRED`, `FIELD_UNKNOWN` | A missing field, or one the schema does not define |
| `WRONG_TYPE` | For example a version written as `"1"` or `1.0`, or a duration written as a bare number such as `30` |
| `INVALID_VALUE` | A value outside its grammar or list, such as `kind: Contract`, `"30"`, `30sec` or `requireHumanApproval: false` |
| `OUT_OF_RANGE` | A length, count, integer or duration outside its bounds, including a data path of more than 8 segments or a segment longer than 64 characters |
| `DUPLICATE_VALUE` | A repeated event source, invariant ID or end event type |
| `EVENT_TYPE_NOT_LISTED` | A rule names an event type missing from `spec.eventSources` |
| `RULE_TYPE_NOT_SUPPORTED` | `expression` or `state_transition`, reserved for a later release |

Some values are refused because they could never mean what they say:

- a temporal sequence whose end types include its start type (`INVALID_VALUE`), because the start event would
  satisfy its own rule;
- `operator: less_than` with `threshold: 0` (`OUT_OF_RANGE`), because nothing is fewer than zero;
- a data path segment named `__proto__`, `constructor` or `prototype` (`INVALID_VALUE`), which would reach a
  JavaScript object's prototype if code ever walked event data by it.

## Fields that are names

| Field | Rule |
|---|---|
| `metadata.name`, `spec.target.*`, invariant `id`, `recovery.policyRef` | A slug: lowercase letters and digits in groups joined by single hyphens, at most 63 characters. `project` and `system` are the registered slugs, which are unique in an organization; display names are not |
| `metadata.labels` keys | Lowercase letters, digits, `.`, `_`, `/` and `-`, beginning and ending with a letter or digit, at most 63 characters |
| `metadata.displayName`, `metadata.owner`, label values, invariant `description` | Printable text: up to 120, 120, 63 and 500 characters |

## Normalization

The normalized form:

- writes paths as `data.…`, even when the author wrote `payload.…`;
- stores durations as milliseconds, in fields renamed with `Ms` (`window` becomes `windowMs`);
- fills in defaults: labels `{}`, allowed lateness 30 s, objective counts 0, `groupBy` the aggregate key, and
  2 concurrent recovery runs.

Comments, spacing, key order, quoting, flow or block style, the duration's unit and the choice of YAML or JSON
do not change the checksum.

## What the JSON Schemas cannot say

The validator also enforces, and `src/schemas.test.ts` lists:

- YAML's subset, the size limit and the depth limit;
- printable text, without control or format characters;
- the bounds of durations;
- data path segments named `__proto__`, `constructor` or `prototype`;
- unique invariant IDs;
- references between fields: event types listed in `spec.eventSources`, and an end type that differs from its
  start type;
- that `1.0` is not an integer.
