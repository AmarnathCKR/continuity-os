import {
  createCipheriv,
  createDecipheriv,
  createHash,
  hkdfSync,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";

/** 256 random bits, for session IDs, login cookies and CSRF tokens. */
export const randomToken = (): string => randomBytes(32).toString("base64url");

export const sha256 = (value: string): string =>
  createHash("sha256").update(value).digest("base64url");

/** Compares secrets in constant time. */
export function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

/** Thrown when a stored value cannot be decrypted: wrong key, tampered or moved to another key. */
export class DecryptionError extends Error {
  override name = "DecryptionError";
}

interface Key {
  readonly id: string;
  readonly bytes: Buffer;
}

/** Derives a 256-bit key from a configured secret. Its ID is not secret and names it in stored values. */
function deriveKey(secret: string): Key {
  const bytes = Buffer.from(
    hkdfSync(
      "sha256",
      secret,
      "continuityos-console",
      "session-aes-256-gcm",
      32,
    ),
  );
  return {
    id: sha256(`key-id:${bytes.toString("base64url")}`).slice(0, 8),
    bytes,
  };
}

/**
 * Encrypts session records with AES-256-GCM (ADR-0005). Each value is bound to the Redis key it is
 * stored under, so a value copied to another key does not decrypt. New values use the current key;
 * the previous key still decrypts, so that rotating the key does not end every session at once.
 */
export class SessionCipher {
  readonly #current: Key;
  readonly #keys: ReadonlyMap<string, Key>;

  constructor(secret: string, previousSecret?: string) {
    this.#current = deriveKey(secret);
    const keys = [this.#current];
    if (previousSecret !== undefined) keys.push(deriveKey(previousSecret));
    this.#keys = new Map(keys.map((key) => [key.id, key]));
  }

  encrypt(plaintext: string, boundTo: string): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.#current.bytes, iv);
    cipher.setAAD(Buffer.from(boundTo));
    const body = Buffer.concat([
      cipher.update(plaintext, "utf8"),
      cipher.final(),
      cipher.getAuthTag(),
    ]);
    return [
      this.#current.id,
      iv.toString("base64url"),
      body.toString("base64url"),
    ].join(".");
  }

  decrypt(stored: string, boundTo: string): string {
    const [id = "", iv = "", body = "", ...rest] = stored.split(".");
    const key = this.#keys.get(id);
    const data = Buffer.from(body, "base64url");
    if (!key || rest.length > 0 || data.length < 16)
      throw new DecryptionError("Unknown key or malformed value");
    try {
      const decipher = createDecipheriv(
        "aes-256-gcm",
        key.bytes,
        Buffer.from(iv, "base64url"),
      );
      decipher.setAAD(Buffer.from(boundTo));
      decipher.setAuthTag(data.subarray(-16));
      return Buffer.concat([
        decipher.update(data.subarray(0, -16)),
        decipher.final(),
      ]).toString("utf8");
    } catch (error) {
      throw new DecryptionError("Authentication failed", { cause: error });
    }
  }
}
