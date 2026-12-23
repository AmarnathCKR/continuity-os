// In every current browser; not in TypeScript's library yet.
declare global {
  interface JSON {
    parse(
      text: string,
      reviver: (
        key: string,
        value: unknown,
        context?: { readonly source?: string },
      ) => unknown,
    ): unknown;
    rawJSON?(text: string): unknown;
  }
}

/** Whether this browser can keep numbers that JavaScript would round. */
export const keepsExactNumbers = (): boolean => JSON.rawJSON !== undefined;

/**
 * Parses JSON whose numbers must be shown as they are, such as 12345678901234567890. The result is only for
 * `showJson`: a number that JavaScript would write differently is an object there. Do not cache it, because a
 * copy of that object loses its meaning.
 */
export function parseExactJson(text: string): unknown {
  return JSON.parse(text, (_key, value, context) =>
    typeof value === "number" &&
    context?.source !== undefined &&
    JSON.rawJSON !== undefined &&
    JSON.stringify(value) !== context.source
      ? JSON.rawJSON(context.source)
      : value,
  );
}

/**
 * Characters that show nothing or change how the text around them is shown, such as U+202E, which reverses
 * it, and variation selectors. JSON.stringify already escapes the other control characters.
 */
const HIDDEN =
  /[\u007f-\u009f\u2800\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/gu;

/** Indented JSON text for reading. Hidden characters are escaped, which leaves it the same JSON. */
export const showJson = (value: unknown): string =>
  JSON.stringify(value, null, 2).replace(HIDDEN, (character) =>
    Array.from(
      { length: character.length },
      (_, index) =>
        `\\u${character.charCodeAt(index).toString(16).padStart(4, "0")}`,
    ).join(""),
  );

const RIGHT_TO_LEFT =
  /[\u0590-\u08ff\ufb1d-\ufdff\ufe70-\ufefc\u{10800}-\u{10fff}\u{1e800}-\u{1efff}]/u;

/**
 * Splits JSON text so that each string with right-to-left letters stands alone, at the odd positions. Shown in
 * one run, such letters would move the punctuation and digits after them, and a value could appear where its
 * key belongs.
 */
export function splitRightToLeft(text: string): string[] {
  if (!RIGHT_TO_LEFT.test(text)) return [text];
  const parts: string[] = [];
  let end = 0;
  for (const match of text.matchAll(/"[^"\\]*(?:\\.[^"\\]*)*"/g)) {
    if (!RIGHT_TO_LEFT.test(match[0])) continue;
    parts.push(text.slice(end, match.index), match[0]);
    end = match.index + match[0].length;
  }
  parts.push(text.slice(end));
  return parts;
}

/** Hidden characters, spaces other than U+0020, and spaces that HTML would drop: at either end, or repeated. */
const UNSEEN =
  /[\u2800\p{C}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]|(?! )\p{Zs}|^ | $|(?<= ) /gu;

/**
 * Splits text into what can be read and, at the odd positions, the names of characters that cannot, such as
 * U+0020 for a space at the end. Two values that differ must never look the same.
 */
export function splitUnseen(text: string): string[] {
  const parts: string[] = [];
  let end = 0;
  for (const match of text.matchAll(UNSEEN)) {
    const code = match[0].codePointAt(0) ?? 0;
    parts.push(
      text.slice(end, match.index),
      `U+${code.toString(16).toUpperCase().padStart(4, "0")}`,
    );
    end = match.index + match[0].length;
  }
  parts.push(text.slice(end));
  return parts;
}
