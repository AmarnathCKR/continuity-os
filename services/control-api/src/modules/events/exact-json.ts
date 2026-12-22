// In Node.js 22 and later; not in TypeScript's library yet.
declare global {
  interface JSON {
    parse(
      text: string,
      reviver: (
        key: string,
        value: unknown,
        context: { readonly source?: string },
      ) => unknown,
    ): unknown;
    rawJSON(text: string): unknown;
  }
}

/**
 * Parses JSON whose numbers must come out as they went in. A number that JavaScript would write
 * differently, such as 12345678901234567890, is kept as its text, and JSON.stringify writes that text.
 * Only for values that are sent on, not computed with.
 */
export function parseExactJson(text: string): unknown {
  return JSON.parse(text, (_key, value, { source }) =>
    typeof value === "number" &&
    source !== undefined &&
    JSON.stringify(value) !== source
      ? JSON.rawJSON(source)
      : value,
  );
}
