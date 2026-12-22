// Writes data/format-characters.json: every Unicode format character (category Cf) as code point
// ranges, from the Unicode version of the Node.js that runs it. Both validators read the checked-in
// file, so a different Unicode version in Go or a newer Node cannot make them disagree (ADR-0006,
// section 2). Rerun only on purpose, and update the Go side in the same change.
import { writeFileSync } from "node:fs";

const FORMAT = /^\p{Cf}$/u;
const ranges: [number, number][] = [];
for (let codePoint = 0; codePoint <= 0x10ffff; codePoint++) {
  if (codePoint >= 0xd800 && codePoint <= 0xdfff) continue;
  if (!FORMAT.test(String.fromCodePoint(codePoint))) continue;
  const last = ranges.at(-1);
  if (last && last[1] === codePoint - 1) last[1] = codePoint;
  else ranges.push([codePoint, codePoint]);
}

const hex = (codePoint: number) =>
  codePoint.toString(16).toUpperCase().padStart(4, "0");
const file = {
  description:
    "Unicode format characters (category Cf), excluded from plain-text attributes by ADR-0006.",
  unicodeVersion: process.versions.unicode,
  ranges: ranges.map(([first, last]) => [hex(first), hex(last)]),
};
const target = new URL("../data/format-characters.json", import.meta.url);
// One range per line, as the formatter (Biome) writes it, so that a regeneration passes `make lint`.
const text = JSON.stringify(file, null, 2).replace(
  /\[\s+("[0-9A-F]+"),\s+("[0-9A-F]+")\s+\]/g,
  "[$1, $2]",
);
writeFileSync(target, `${text}\n`);
console.log(
  `Wrote ${ranges.length} ranges from Unicode ${file.unicodeVersion}.`,
);
