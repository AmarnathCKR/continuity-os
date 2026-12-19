import { Bff } from "./bff.ts";
import { loadConfig } from "./config.ts";
import { SessionCipher } from "./crypto.ts";
import { OpenIdProvider } from "./oidc.ts";
import { connectRedis } from "./redis.ts";
import { SessionStore } from "./sessions.ts";

/** One JSON line per event, with known fields only. Never tokens, cookies, URLs or messages. */
function log(
  event: string,
  fields: Record<string, string | number | boolean> = {},
): void {
  process.stdout.write(
    `${JSON.stringify({ time: new Date().toISOString(), service: "console", event, ...fields })}\n`,
  );
}

let instance: Bff | undefined;

/** The server's single BFF, created on first use from the process environment. */
export function bff(): Bff {
  if (instance) return instance;
  const config = loadConfig(process.env);
  const redis = connectRedis(config.REDIS_URL, (error) =>
    log("redis_error", { reason: error.name }),
  );
  const sessions = new SessionStore(
    redis.store,
    new SessionCipher(
      config.SESSION_ENCRYPTION_KEY,
      config.SESSION_PREVIOUS_ENCRYPTION_KEY,
    ),
    {
      prefix: `${config.REDIS_KEY_PREFIX}console:`,
      idleMinutes: config.SESSION_IDLE_MINUTES,
      absoluteHours: config.SESSION_ABSOLUTE_HOURS,
      // A refresh makes up to three provider requests (discovery, token, signing keys), each limited
      // by the timeout. The lock must outlast them all; a late write is refused in any case.
      refreshLockMs: 3 * config.REQUEST_TIMEOUT_MS + 5_000,
    },
  );
  const provider = new OpenIdProvider({
    issuer: config.OIDC_ISSUER_URL,
    clientId: config.OIDC_CLIENT_ID,
    clientSecret: config.OIDC_CLIENT_SECRET,
    redirectUri: config.OIDC_REDIRECT_URI,
    timeoutMs: config.REQUEST_TIMEOUT_MS,
  });
  instance = new Bff(
    sessions,
    provider,
    {
      consoleUrl: config.CONSOLE_URL,
      redirectUri: config.OIDC_REDIRECT_URI,
      apiBaseUrl: config.CONTROL_API_BASE_URL,
      timeoutMs: config.REQUEST_TIMEOUT_MS,
    },
    log,
  );
  return instance;
}
