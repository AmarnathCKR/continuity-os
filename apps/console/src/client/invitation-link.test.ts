import { expect, test } from "vitest";
import { tokenInFragment } from "./invitation-link.ts";

const TOKEN = "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789-_abcde";

test("reads a well-formed token from the fragment only", () => {
  expect(TOKEN).toHaveLength(43);
  expect(tokenInFragment(`#token=${TOKEN}`)).toBe(TOKEN);
  expect(tokenInFragment(`#other=1&token=${TOKEN}`)).toBe(TOKEN);
  expect(tokenInFragment("#token=short")).toBeNull();
  expect(tokenInFragment(`#token=${TOKEN}x`)).toBeNull();
  expect(tokenInFragment("")).toBeNull();
});
