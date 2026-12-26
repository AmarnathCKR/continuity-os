// Hostile and boundary input: size, depth and arbitrary text never make the parser throw or work without bound.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { MAX_DOCUMENT_BYTES, parseContract } from "./index.ts";

const sample = readFileSync(
  new URL("../fixtures/order-checkout.contract.yaml", import.meta.url),
  "utf8",
);

function codes(text: string): string[] {
  const result = parseContract(text);
  return result.ok ? [] : result.problems.map((p) => p.code);
}

test("a document of exactly 64 KiB is read, one byte more is refused", () => {
  const padding = (bytes: number) =>
    `${sample}#${"x".repeat(bytes - Buffer.byteLength(sample) - 2)}\n`;
  const exact = padding(MAX_DOCUMENT_BYTES);
  assert.equal(Buffer.byteLength(exact), MAX_DOCUMENT_BYTES);
  assert.equal(parseContract(exact).ok, true);
  assert.deepEqual(codes(padding(MAX_DOCUMENT_BYTES + 1)), [
    "DOCUMENT_TOO_LARGE",
  ]);
});

test("the size limit counts UTF-8 bytes, not characters", () => {
  const text = `${sample}# ${"é".repeat(MAX_DOCUMENT_BYTES / 2)}\n`;
  assert.ok(text.length < MAX_DOCUMENT_BYTES * 1.1);
  assert.deepEqual(codes(text), ["DOCUMENT_TOO_LARGE"]);
});

test("64 KiB of opening brackets is refused without exhausting the stack", () => {
  for (const bracket of ["[", "{", "- "]) {
    const text = bracket.repeat(
      Math.floor(MAX_DOCUMENT_BYTES / bracket.length),
    );
    const result = parseContract(text);
    assert.equal(result.ok, false, bracket);
  }
});

test("16 levels of nesting are read and 17 are refused", () => {
  // The root map is level 1 and metadata level 2, so `extra` holds levels 3 and deeper.
  const nested = (levels: number) =>
    sample.replace(
      "  owner: commerce-platform",
      `  owner: commerce-platform\n  extra: ${"[".repeat(levels - 2)}1${"]".repeat(levels - 2)}`,
    );
  assert.deepEqual(codes(nested(16)), ["FIELD_UNKNOWN"]);
  assert.deepEqual(codes(nested(17)), ["TOO_DEEP"]);
});

test("arbitrary text never throws", () => {
  const alphabet = [
    "a",
    ":",
    " ",
    "\n",
    "-",
    "[",
    "]",
    "{",
    "}",
    "&",
    "*",
    "!",
    "%",
    "#",
    '"',
    "'",
    "|",
    ">",
    "?",
    ",",
    "\\",
    "\t",
    "\u0000",
    "\uFEFF",
    "é",
    "\uD83D\uDE00",
    "\uD800",
  ];
  let seed = 7;
  const next = () => {
    seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
    return seed;
  };
  for (let run = 0; run < 2_000; run++) {
    let text = "";
    const length = next() % 200;
    for (let i = 0; i < length; i++) text += alphabet[next() % alphabet.length];
    const result = parseContract(text);
    assert.equal(typeof result.ok, "boolean");
  }
});

test("mutated sample documents never throw", () => {
  let seed = 11;
  const next = () => {
    seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
    return seed;
  };
  for (let run = 0; run < 500; run++) {
    const at = next() % sample.length;
    const text = `${sample.slice(0, at)}${"&*!|>:[{-".charAt(next() % 9)}${sample.slice(at + (next() % 3))}`;
    assert.equal(typeof parseContract(text).ok, "boolean");
  }
});

test("problems found while reading are capped, and keys that cannot be shown stay out of paths", () => {
  // A 30,000-character explicit key, then 2,500 strings that each hold a lone surrogate.
  const longKey = `? ${"a".repeat(30_000)}\n:\n${'  - "\\uD800"\n'.repeat(2_500)}`;
  const many = "1: a\n".repeat(Math.floor(MAX_DOCUMENT_BYTES / 6));
  for (const text of [longKey, many]) {
    const result = parseContract(text);
    assert.equal(result.ok, false);
    assert.ok(!result.ok && result.problems.length <= 50);
    assert.ok(JSON.stringify(result).length < 10_000);
  }
});

test("repeated keys are found in linear time", () => {
  // 16,000 distinct three-letter keys in one flow map: the yaml package's own check is quadratic.
  const letters = "abcdefghijklmnopqrstuvwxyz";
  const keys = Array.from(
    { length: 16_000 },
    (_, i) =>
      `${letters[i % 26]}${letters[Math.floor(i / 26) % 26]}${letters[Math.floor(i / 676) % 26]}`,
  );
  const started = performance.now();
  const result = parseContract(`{${keys.join(",")}}`);
  assert.equal(result.ok, false);
  // About 50 ms here; the quadratic check took 1.5 s. The bound is loose so that a busy machine passes.
  assert.ok(performance.now() - started < 750);
});

test("nesting at every depth up to the size limit is refused without throwing", () => {
  for (let depth = 17; depth <= 30_000; depth = Math.ceil(depth * 1.5)) {
    for (const [open, close] of [
      ["[", "]"],
      ["{a: ", "}"],
    ] as const) {
      const text = `${open.repeat(depth)}1${close.repeat(depth)}`;
      if (Buffer.byteLength(text) > MAX_DOCUMENT_BYTES) continue;
      const result = parseContract(text);
      assert.equal(result.ok, false, `${open} ${depth}`);
    }
  }
});

test("positionOf finds a value, or its nearest ancestor", async () => {
  const { positionOf } = await import("./index.ts");
  assert.deepEqual(positionOf(sample, "/metadata/version"), {
    line: 8,
    column: 12,
  });
  assert.deepEqual(positionOf(sample, "/spec/invariants/1/evaluation/within"), {
    line: 62,
    column: 17,
  });
  // A field that is not there points at the map that should hold it.
  assert.deepEqual(positionOf(sample, "/spec/target/missing"), {
    line: 16,
    column: 5,
  });
  assert.deepEqual(positionOf("not: [valid", "/spec"), { line: 1, column: 1 });
});
