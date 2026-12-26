// Every shared fixture gives exactly its expected result: the normalized form and checksum of a valid
// document, or each problem's code, path, line and column. The Go evaluator decodes the same normalized
// forms (task 05).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { type Problem, parseContract } from "./index.ts";

interface Case {
  readonly name: string;
  readonly document: string;
  readonly expect:
    | {
        readonly ok: true;
        readonly checksum: string;
        readonly normalized?: unknown;
        readonly sameChecksumAs?: string;
      }
    | { readonly ok: false; readonly problems: readonly Problem[] };
}

const cases: Case[] = JSON.parse(
  readFileSync(new URL("../fixtures/documents.json", import.meta.url), "utf8"),
);
const byName = new Map(cases.map((c) => [c.name, c]));

test("fixture names are unique", () => {
  assert.equal(byName.size, cases.length);
});

for (const c of cases) {
  test(c.name, () => {
    const result = parseContract(c.document);
    if (!c.expect.ok) {
      assert.equal(result.ok, false);
      assert.deepEqual(result.ok ? [] : result.problems, c.expect.problems);
      return;
    }
    assert.ok(result.ok, JSON.stringify(result.ok ? null : result.problems));
    assert.equal(result.checksum, c.expect.checksum);
    if (c.expect.sameChecksumAs !== undefined) {
      const other = byName.get(c.expect.sameChecksumAs);
      assert.ok(other?.expect.ok);
      assert.equal(result.checksum, other.expect.checksum);
    } else {
      assert.deepEqual(result.normalized, c.expect.normalized);
    }
  });
}

test("the sample file parses to the first fixture", () => {
  const text = readFileSync(
    new URL("../fixtures/order-checkout.contract.yaml", import.meta.url),
    "utf8",
  );
  const result = parseContract(text);
  const first = cases[0];
  assert.ok(result.ok && first?.expect.ok);
  assert.equal(result.checksum, first.expect.checksum);
});
