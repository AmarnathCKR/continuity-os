import assert from "node:assert/strict";
import { test } from "node:test";
import { canonicalJson, checksum } from "./canonical.ts";

test("members are sorted by UTF-16 code units, as RFC 8785 requires", () => {
  // U+1F600 is stored as the surrogates D83D DE00, which sort before U+FB01 in UTF-16 but after it in UTF-8.
  assert.equal(
    canonicalJson({ "\uFB01": 1, "\u{1F600}": 2, b: 3, a: 4 }),
    '{"a":4,"b":3,"\u{1F600}":2,"\uFB01":1}',
  );
});

test("strings are escaped as JSON.stringify escapes them, with no whitespace", () => {
  assert.equal(
    canonicalJson({ s: 'q"\\\n\u0001é', l: [true, null, 0] }),
    '{"l":[true,null,0],"s":"q\\"\\\\\\n\\u0001é"}',
  );
});

test("only safe integers are numbers", () => {
  assert.throws(() => canonicalJson(1.5), TypeError);
  assert.throws(() => canonicalJson(2 ** 53), TypeError);
  assert.equal(canonicalJson(-0), "0");
});

test("the checksum is the SHA-256 of the canonical text", () => {
  assert.equal(
    checksum("{}"),
    "44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a",
  );
});
