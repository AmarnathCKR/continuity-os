import { expect, test } from "vitest";
import {
  parseExactJson,
  showJson,
  splitRightToLeft,
  splitUnseen,
} from "./exact-json.ts";

const shown = (text: string) => showJson(parseExactJson(text));

test("numbers are shown as they were sent, however large or precise", () => {
  const text = `{
  "a": 12345678901234567890,
  "b": 0.10000000000000000001,
  "c": 100000000000000000000,
  "d": [
    1,
    -0.5
  ]
}`;
  expect(shown(text)).toBe(text);
});

test("hidden characters are shown as escapes, and the text stays the same JSON", () => {
  // Right-to-left override, zero-width space, line separator, delete, and a tag character outside the BMP.
  const value = { "a\u202eb": "x\u200by\u2028z\u007f\u{e0041}", plain: "é😀" };
  const text = showJson(value);
  expect(text).toContain('"a\\u202eb"');
  expect(text).toContain("x\\u200by\\u2028z\\u007f\\udb40\\udc41");
  expect(text).toContain("é😀");
  expect(JSON.parse(text)).toEqual(value);
  // Variation selectors, a combining joiner, a Hangul filler and a blank Braille pattern.
  expect(showJson("paid\ufe0f\u{e0100}\u034f\u3164\u2800")).toBe(
    '"paid\\ufe0f\\udb40\\udd00\\u034f\\u3164\\u2800"',
  );
});

test("values that differ only in what cannot be seen are shown differently", () => {
  const shown = [
    "order 1",
    "order  1",
    "order 1 ",
    " ",
    "order\u00a01",
    "order 1\ufe0f",
  ].map(splitUnseen);
  expect(shown).toEqual([
    ["order 1"],
    ["order ", "U+0020", "1"],
    ["order 1", "U+0020", ""],
    ["", "U+0020", ""],
    ["order", "U+00A0", "1"],
    ["order 1", "U+FE0F", ""],
  ]);
});

test("strings with right-to-left letters stand alone, and nothing is lost", () => {
  const text = '{\n  "\u05d0 \\"1": 2,\n  "plain": "x"\n}';
  const parts = splitRightToLeft(text);
  expect(parts).toHaveLength(3);
  expect(parts[1]).toBe('"\u05d0 \\"1"');
  expect(parts.join("")).toBe(text);
  expect(splitRightToLeft('{"a": 1}')).toEqual(['{"a": 1}']);
});

test("a member named __proto__ is shown like any other", () => {
  expect(shown('{"__proto__":{"admin":true}}')).toContain('"__proto__": {');
});
