import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import type { KeyValueStore } from "./sessions.ts";

/** An in-memory stand-in for Redis, with expiry and a switch that makes every call fail. */
export class MemoryStore implements KeyValueStore {
  readonly entries = new Map<string, { value: string; expiresAt: number }>();
  down = false;

  #live(key: string) {
    const entry = this.entries.get(key);
    if (entry && entry.expiresAt <= Date.now()) this.entries.delete(key);
    return this.entries.get(key);
  }

  #check() {
    if (this.down) throw new Error("Redis is not connected");
  }

  async get(key: string) {
    this.#check();
    return this.#live(key)?.value ?? null;
  }

  async set(
    key: string,
    value: string,
    options: { ttlMs: number; only?: "NX" } | { only: "XX" },
  ) {
    this.#check();
    const existing = this.#live(key);
    if (options.only === "XX") {
      if (!existing) return false;
      this.entries.set(key, { value, expiresAt: existing.expiresAt });
      return true;
    }
    if (options.only === "NX" && existing) return false;
    this.entries.set(key, { value, expiresAt: Date.now() + options.ttlMs });
    return true;
  }

  async getDel(key: string) {
    this.#check();
    const value = this.#live(key)?.value ?? null;
    this.entries.delete(key);
    return value;
  }

  async expire(key: string, ttlMs: number) {
    this.#check();
    const existing = this.#live(key);
    if (!existing) return false;
    existing.expiresAt = Date.now() + ttlMs;
    return true;
  }

  async del(key: string) {
    this.#check();
    this.entries.delete(key);
  }

  async delIfEquals(key: string, value: string) {
    this.#check();
    if (this.#live(key)?.value === value) this.entries.delete(key);
  }

  async setIfLocked(
    key: string,
    value: string,
    lockKey: string,
    owner: string,
  ) {
    this.#check();
    if (this.#live(lockKey)?.value !== owner) return "unlocked" as const;
    const existing = this.#live(key);
    if (!existing) return "missing" as const;
    this.entries.set(key, { value, expiresAt: existing.expiresAt });
    return "set" as const;
  }
}

export interface RecordedRequest {
  readonly method: string;
  readonly url: string;
  readonly headers: IncomingHttpHeaders;
  readonly body: string;
}

/** A local HTTP server standing in for the control API. Records every request it receives. */
export async function startUpstream(
  respond: (request: RecordedRequest) => {
    status?: number;
    headers?: Record<string, string>;
    body?: unknown;
  } = () => ({ body: { ok: true } }),
) {
  const requests: RecordedRequest[] = [];
  const server = createServer((incoming, outgoing) => {
    const chunks: Buffer[] = [];
    incoming.on("data", (chunk: Buffer) => chunks.push(chunk));
    incoming.on("end", () => {
      const request = {
        method: incoming.method ?? "",
        url: incoming.url ?? "",
        headers: incoming.headers,
        body: Buffer.concat(chunks).toString(),
      };
      requests.push(request);
      const reply = respond(request);
      outgoing.writeHead(reply.status ?? 200, {
        "content-type": "application/json",
        ...reply.headers,
      });
      outgoing.end(JSON.stringify(reply.body ?? {}));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}/api/v1`,
    requests,
    // Responses that a test never read keep their connections busy, so close them all.
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

/** Collects the Set-Cookie values of a response by cookie name. */
export function setCookies(response: Response): Map<string, string> {
  const result = new Map<string, string>();
  for (const value of response.headers.getSetCookie()) {
    const name = value.split("=")[0] ?? "";
    result.set(name, value);
  }
  return result;
}

/** The value part of a Set-Cookie header. */
export const cookieValue = (setCookie: string | undefined) =>
  setCookie?.split(";")[0]?.split("=").slice(1).join("=") ?? "";
