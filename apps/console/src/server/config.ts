import { z } from "zod";

const LOOPBACK = ["localhost", "127.0.0.1", "[::1]"];

/** Unencrypted connections are accepted only on this machine. */
function isSecureUrl(value: string, secure: string, plain: string): boolean {
  if (!URL.canParse(value)) return false;
  const { protocol, hostname } = new URL(value);
  return (
    protocol === secure || (protocol === plain && LOOPBACK.includes(hostname))
  );
}

const url = z
  .string()
  .refine(
    (value) => isSecureUrl(value, "https:", "http:"),
    "Must be HTTPS, or HTTP on localhost",
  );
/** `.env.example` placeholders are published, so they must never work as secrets. */
const notPlaceholder = (value: string) => !value.includes("change_me");
const secret = z
  .string()
  .min(32)
  .refine(notPlaceholder, "Still the .env.example placeholder");

const configSchema = z
  .object({
    APP_ENV: z.enum(["local", "test"]),
    /** Where browsers reach the console. Exact Origin checks compare against it. */
    CONSOLE_URL: url,
    /** The control API, including its base path. Never sent to browsers. */
    CONTROL_API_BASE_URL: url,
    REQUEST_TIMEOUT_MS: z.coerce.number().int().min(100).max(120_000),
    OIDC_ISSUER_URL: url,
    OIDC_CLIENT_ID: z.string().min(1),
    OIDC_CLIENT_SECRET: z
      .string()
      .min(1)
      .refine(notPlaceholder, "Still the .env.example placeholder"),
    OIDC_REDIRECT_URI: url,
    REDIS_URL: z
      .string()
      .refine(
        (value) => isSecureUrl(value, "rediss:", "redis:"),
        "Must be rediss://, or redis:// on localhost",
      ),
    REDIS_KEY_PREFIX: z.string().regex(/^[\w:.-]{1,64}$/),
    SESSION_ENCRYPTION_KEY: secret,
    /** The key before the last rotation, so that existing sessions survive it. */
    SESSION_PREVIOUS_ENCRYPTION_KEY: secret.optional(),
    SESSION_IDLE_MINUTES: z.coerce.number().int().min(1).max(1_440),
    SESSION_ABSOLUTE_HOURS: z.coerce.number().int().min(1).max(24),
  })
  .refine(
    (config) =>
      new URL(config.OIDC_REDIRECT_URI).origin ===
      new URL(config.CONSOLE_URL).origin,
    { path: ["OIDC_REDIRECT_URI"], message: "Must be on CONSOLE_URL" },
  );

export type Config = z.infer<typeof configSchema>;

/** The only settings the console server may receive. Keeps other credentials out of it. */
export const CONFIG_KEYS: readonly string[] = Object.keys(configSchema.shape);

/** Names the invalid settings, never their values. */
export class ConfigError extends Error {
  override name = "ConfigError";
  readonly settings: readonly string[];

  constructor(settings: readonly string[]) {
    super(`Missing or invalid settings: ${settings.join(", ")}`);
    this.settings = settings;
  }
}

export function loadConfig(
  env: Readonly<Record<string, string | undefined>>,
): Config {
  const result = configSchema.safeParse(env);
  if (result.success) return result.data;
  const settings = result.error.issues.map((issue) => String(issue.path[0]));
  throw new ConfigError([...new Set(settings)].sort());
}
