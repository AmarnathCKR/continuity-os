import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  formatUtcMicros,
  isPlainText,
  isUriReference,
  parseTime,
} from "./grammar.ts";

test("the checked-in format characters come from a stated Unicode version", () => {
  const file = JSON.parse(
    readFileSync(
      new URL("../data/format-characters.json", import.meta.url),
      "utf8",
    ),
  ) as { unicodeVersion: string; ranges: [string, string][] };
  assert.match(file.unicodeVersion, /^\d+\.\d+$/);
  // Bidirectional controls, zero-width characters, the byte order mark and tag characters.
  for (const character of [
    "\u00ad",
    "\u200b",
    "\u200e",
    "\u202e",
    "\u2066",
    "\ufeff",
    "\u{e0041}",
  ]) {
    assert.equal(
      isPlainText(`a${character}b`, 1, 10),
      false,
      character.codePointAt(0)?.toString(16),
    );
  }
  for (const character of ["é", "注", "😀", "\u00a0", " "]) {
    assert.equal(isPlainText(`a${character}b`, 1, 10), true, character);
  }
});

test("URI-reference structure", () => {
  const valid = [
    "/a",
    "a",
    "a/b:c",
    "?q",
    "#f",
    "https://h.example:8443/p?q=1#f",
    "mailto:a@b",
    "//[::1]/x",
    "//user@[2001:db8::1]:80",
    "//[v1.fe80::a+en1]",
    "%41",
    "//u:p@h.example:80/x",
    "//h:",
  ];
  const invalid = [
    "a b",
    "%4",
    "%GG",
    "1a:b",
    ":a",
    "a#b#c",
    "//[::1",
    "//::1]",
    "//[::1][::2]",
    "//[::1]x",
    "/p[1]",
    "//h/[x]",
    "//[g::1]",
    "é",
    "//a:b:c",
    "http://h:abc",
    "//u@v@h",
    "//[::1]:8o",
    "//u[1]@h",
  ];
  for (const value of valid) assert.equal(isUriReference(value), true, value);
  for (const value of invalid)
    assert.equal(isUriReference(value), false, value);
  assert.equal(isUriReference("/relative", true), false);
  assert.equal(isUriReference("continuityos://schemas/x", true), true);
});

test("times convert to UTC microseconds across offsets and early years", () => {
  const utc = (value: string) => {
    const parsed = parseTime(value);
    return parsed === undefined
      ? undefined
      : formatUtcMicros(parsed.epochMicros);
  };
  assert.equal(utc("2026-12-31T23:30:00-01:00"), "2027-01-01T00:30:00.000000Z");
  assert.equal(
    utc("2024-02-29T23:59:59.999999999+00:00"),
    "2024-02-29T23:59:59.999999Z",
  );
  assert.equal(utc("1969-12-31T23:59:59.5Z"), "1969-12-31T23:59:59.500000Z");
  assert.equal(utc("0099-01-01T00:00:00Z"), "0099-01-01T00:00:00.000000Z");
  assert.equal(utc("2000-02-29T00:00:00Z"), "2000-02-29T00:00:00.000000Z");
  assert.equal(utc("1900-02-29T00:00:00Z"), undefined);
  assert.equal(utc("2026-04-31T00:00:00Z"), undefined);
  assert.equal(utc("2026-12-21T24:00:00Z"), undefined);
  assert.equal(utc("2026-12-21T11:60:00Z"), undefined);
  assert.equal(utc("2026-12-21T11:59:30+05:60"), undefined);
});
