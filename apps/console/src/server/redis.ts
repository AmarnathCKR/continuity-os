import { setTimeout } from "node:timers/promises";
import { createClient } from "redis";
import type { KeyValueStore } from "./sessions.ts";

const DELETE_IF_EQUALS = `if redis.call("get", KEYS[1]) == ARGV[1] then
  return redis.call("del", KEYS[1])
end
return 0`;

/** Returns 1 when set, 0 when the key is missing, -1 when the lock is not held by the caller. */
const SET_IF_LOCKED = `if redis.call("get", KEYS[2]) ~= ARGV[2] then
  return -1
end
if redis.call("set", KEYS[1], ARGV[1], "XX", "KEEPTTL") then
  return 1
end
return 0`;

/**
 * Connects to Redis. Commands sent while it is unreachable fail at once instead of waiting in a queue,
 * so a request is refused with 503 rather than held open (ADR-0005, failure behavior).
 */
export function connectRedis(
  url: string,
  onError: (error: Error) => void,
): { store: KeyValueStore; close: () => Promise<void> } {
  const client = createClient({
    url,
    disableOfflineQueue: true,
    socket: {
      connectTimeout: 2_000,
      reconnectStrategy: (retries) => Math.min(100 * 2 ** retries, 2_000),
    },
  });
  // Without a listener, a lost connection would stop the process.
  client.on("error", onError);
  let connectedOnce = false;
  client.on("ready", () => {
    connectedOnce = true;
  });
  // While Redis is down, connect() keeps retrying and never settles, so waits on it are bounded.
  const connecting = client.connect().catch(onError);

  const ready = async () => {
    // Only the first requests after startup wait for the connection. Later outages fail at once.
    if (!client.isReady && !connectedOnce)
      await Promise.race([connecting, setTimeout(2_000)]);
    if (!client.isReady) throw new Error("Redis is not connected");
  };

  const store: KeyValueStore = {
    async get(key) {
      await ready();
      return client.get(key);
    },
    async set(key, value, options) {
      await ready();
      const result =
        options.only === "XX"
          ? await client.set(key, value, {
              condition: "XX",
              expiration: "KEEPTTL",
            })
          : await client.set(key, value, {
              expiration: { type: "PX", value: options.ttlMs },
              ...(options.only === "NX" && { condition: "NX" as const }),
            });
      return result === "OK";
    },
    async getDel(key) {
      await ready();
      return client.getDel(key);
    },
    async expire(key, ttlMs) {
      await ready();
      return (await client.pExpire(key, Math.max(1, Math.floor(ttlMs)))) === 1;
    },
    async del(key) {
      await ready();
      await client.del(key);
    },
    async delIfEquals(key, value) {
      await ready();
      await client.eval(DELETE_IF_EQUALS, { keys: [key], arguments: [value] });
    },
    async setIfLocked(key, value, lockKey, owner) {
      await ready();
      const result = await client.eval(SET_IF_LOCKED, {
        keys: [key, lockKey],
        arguments: [value, owner],
      });
      return result === 1 ? "set" : result === 0 ? "missing" : "unlocked";
    },
  };
  return {
    store,
    close: async () => {
      if (client.isReady) await client.close();
      else client.destroy();
    },
  };
}
