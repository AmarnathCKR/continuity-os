import { describe, expect, test } from "vitest";
import { DecryptionError, randomToken, SessionCipher } from "./crypto.ts";

const A = "a".repeat(32);
const B = "b".repeat(32);

describe("SessionCipher", () => {
  test("encrypts so that the plaintext is not visible, and decrypts it again", () => {
    const cipher = new SessionCipher(A);
    const stored = cipher.encrypt('{"accessToken":"secret-token"}', "key-1");
    expect(stored).not.toContain("secret-token");
    expect(cipher.decrypt(stored, "key-1")).toBe(
      '{"accessToken":"secret-token"}',
    );
    // A fresh IV every time.
    expect(cipher.encrypt("same", "key-1")).not.toBe(
      cipher.encrypt("same", "key-1"),
    );
  });

  test("refuses tampered values, values moved to another key and the wrong secret", () => {
    const cipher = new SessionCipher(A);
    const stored = cipher.encrypt("value", "key-1");
    const [id, iv, body = ""] = stored.split(".");
    // Every byte in turn, of the text and of the tag. Altering the bytes always changes something; replacing a
    // letter of the encoded text may not.
    const altered = [...Buffer.from(body, "base64url").keys()].map((index) => {
      const bytes = Buffer.from(body, "base64url");
      bytes.writeUInt8(bytes.readUInt8(index) ^ 1, index);
      return [`${id}.${iv}.${bytes.toString("base64url")}`, "key-1"] as const;
    });
    expect(altered).toHaveLength("value".length + 16);
    for (const [value, boundTo] of [
      ...altered,
      [stored, "key-2"],
      [`${stored}.extra`, "key-1"],
      ["nonsense", "key-1"],
    ] as const)
      expect(() => cipher.decrypt(value, boundTo)).toThrow(DecryptionError);
    expect(() => new SessionCipher(B).decrypt(stored, "key-1")).toThrow(
      DecryptionError,
    );
  });

  test("decrypts with the previous key after a rotation, and encrypts with the new one", () => {
    const old = new SessionCipher(A).encrypt("value", "key-1");
    const rotated = new SessionCipher(B, A);
    expect(rotated.decrypt(old, "key-1")).toBe("value");
    const fresh = rotated.encrypt("value", "key-1");
    expect(fresh.split(".")[0]).not.toBe(old.split(".")[0]);
    expect(new SessionCipher(B).decrypt(fresh, "key-1")).toBe("value");
    // Once the previous key is removed, old values no longer decrypt.
    expect(() => new SessionCipher(B).decrypt(old, "key-1")).toThrow(
      DecryptionError,
    );
  });
});

test("random tokens carry 256 bits", () => {
  const token = randomToken();
  expect(Buffer.from(token, "base64url")).toHaveLength(32);
  expect(randomToken()).not.toBe(token);
});
