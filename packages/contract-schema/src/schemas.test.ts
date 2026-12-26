// Keeps the published JSON Schemas consistent with the validator. Every valid fixture must satisfy the
// authored schema, and its normalized form the normalized schema. Every refused fixture whose rule JSON
// Schema can express must fail the authored schema; the others are listed with the reason.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { Ajv2020 } from "ajv/dist/2020.js";
import { parse } from "yaml";
import { parseContract } from "./index.ts";

const read = (path: string): unknown =>
  JSON.parse(readFileSync(new URL(`../${path}`, import.meta.url), "utf8"));

const ajv = new Ajv2020({ strict: true, allErrors: true });
const authored = ajv.compile(read("schemas/contract.v1alpha1.json") as object);
const normalized = ajv.compile(
  read("schemas/contract-normalized.v1alpha1.json") as object,
);

interface Case {
  readonly name: string;
  readonly document: string;
  readonly expect: {
    readonly ok: boolean;
    readonly problems?: readonly { readonly code: string }[];
  };
}
const cases = read("fixtures/documents.json") as Case[];

/** Problems found while reading the text: the document never becomes a value for a schema to check. */
const TEXT_CODES = new Set([
  "DOCUMENT_TOO_LARGE",
  "INVALID_STRING",
  "INVALID_CHARACTER",
  "YAML_SYNTAX",
  "MULTIPLE_DOCUMENTS",
  "DIRECTIVE_NOT_ALLOWED",
  "ALIAS_NOT_ALLOWED",
  "TAG_NOT_ALLOWED",
  "DUPLICATE_KEY",
  "KEY_NOT_STRING",
  "TOO_DEEP",
]);

/** Refused fixtures that pass the authored schema, because JSON Schema cannot say why they are wrong. */
const SCHEMA_CANNOT_EXPRESS: Readonly<Record<string, string>> = {
  "a version with a fraction":
    "number literal text: 1.0 is the integer 1 once parsed",
  "a display name with a tab": "printable text",
  "a display name with a format character": "printable text",
  "lateness below 10 s": "duration bounds",
  "lateness above 10 min": "duration bounds",
  "a window above 24 h": "duration bounds",
  "a window of 0 s": "duration bounds",
  "a repeated invariant ID": "unique values of one member across items",
  "a path segment named __proto__":
    "names refused inside an otherwise valid path",
  "a counted type not listed in eventSources": "references between fields",
  "a start type not listed in eventSources": "references between fields",
  "an end type not listed in eventSources": "references between fields",
  "an end type that is the start type": "references between fields",
};

test("every valid fixture satisfies both schemas", () => {
  for (const c of cases.filter((c) => c.expect.ok)) {
    const value = parse(c.document.replace(/^\uFEFF/, ""), {
      version: "1.2",
      schema: "core",
    });
    assert.ok(authored(value), `${c.name}: ${JSON.stringify(authored.errors)}`);
    const result = parseContract(c.document);
    assert.ok(result.ok);
    assert.ok(
      normalized(result.normalized),
      `${c.name}: ${JSON.stringify(normalized.errors)}`,
    );
  }
});

test("every refused fixture fails the authored schema, unless listed", () => {
  const listed = new Set<string>();
  for (const c of cases.filter((c) => !c.expect.ok)) {
    if (c.expect.problems?.some((p) => TEXT_CODES.has(p.code))) continue;
    const value = parse(c.document, { version: "1.2", schema: "core" });
    const reason = SCHEMA_CANNOT_EXPRESS[c.name];
    if (reason === undefined) {
      assert.equal(authored(value), false, `${c.name} passes the schema`);
    } else {
      listed.add(c.name);
      assert.equal(
        authored(value),
        true,
        `${c.name} is listed as inexpressible (${reason}) but fails the schema`,
      );
    }
  }
  assert.deepEqual(
    [...listed].sort(),
    Object.keys(SCHEMA_CANNOT_EXPRESS).sort(),
  );
});

test("the authored schema refuses the reserved rule types", () => {
  const value = parse(
    readFileSync(
      new URL("../fixtures/order-checkout.contract.yaml", import.meta.url),
      "utf8",
    ),
  ) as {
    spec: { invariants: { evaluation: { type: string } }[] };
  };
  for (const type of ["expression", "state_transition"]) {
    const copy = structuredClone(value);
    const first = copy.spec.invariants[0];
    assert.ok(first);
    first.evaluation.type = type;
    assert.equal(authored(copy), false, type);
  }
});
