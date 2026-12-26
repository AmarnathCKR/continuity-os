import { z } from "zod";

const milliseconds = z.coerce.number().int().min(100).max(120_000);

function isPostgresUrl(value: string): boolean {
  return (
    URL.canParse(value) && /^postgres(?:ql)?:$/.test(new URL(value).protocol)
  );
}

/** Tokens and signing keys may cross a network only over HTTPS. */
function isSecureUrl(value: string): boolean {
  if (!URL.canParse(value)) return false;
  const { protocol, hostname } = new URL(value);
  return (
    protocol === "https:" ||
    (protocol === "http:" &&
      ["localhost", "127.0.0.1", "[::1]"].includes(hostname))
  );
}

const exporter = z.enum(["none", "console"]);

const configSchema = z.object({
  APP_ENV: z.enum(["local", "test"]),
  APP_VERSION: z.string().min(1).max(50),
  LOG_LEVEL: z.enum([
    "fatal",
    "error",
    "warn",
    "info",
    "debug",
    "trace",
    "silent",
  ]),
  CONTROL_API_HOST: z.string().min(1),
  CONTROL_API_PORT: z.coerce.number().int().min(1).max(65_535),
  CONTROL_API_BASE_PATH: z.string().regex(/^(?:\/[a-z0-9-]+)+$/),
  REQUEST_TIMEOUT_MS: milliseconds,
  DATABASE_URL: z.string().refine(isPostgresUrl),
  DB_POOL_MIN: z.coerce.number().int().min(0).max(100),
  DB_POOL_MAX: z.coerce.number().int().min(1).max(100),
  DB_STATEMENT_TIMEOUT_MS: milliseconds,
  // Compared exactly with the token, so it must match what Keycloak writes.
  OIDC_ISSUER_URL: z.string().refine(isSecureUrl),
  OIDC_JWKS_URL: z.string().refine(isSecureUrl),
  OIDC_AUDIENCE: z.string().min(1),
  OIDC_CLIENT_ID: z.string().min(1),
  CURSOR_SIGNING_KEY: z.string().min(32),
  INVITATION_TTL_HOURS: z.coerce.number().int().min(1).max(720),
  // Set by the server; producers cannot choose a longer life (ADR-0008, section 1).
  AGENT_CREDENTIAL_TTL_DAYS: z.coerce.number().int().min(1).max(365),
  IDEMPOTENCY_KEY_RETENTION_HOURS: z.coerce.number().int().min(1).max(720),
  // Counted under the organization lock, so parallel requests cannot exceed it (ADR-0004).
  TENANT_MAX_REGISTERED_SERVICES: z.coerce.number().int().min(1).max(10_000),
  // Contracts with a published version, also counted under the organization lock (ADR-0013, section 8).
  TENANT_MAX_ACTIVE_CONTRACTS: z.coerce.number().int().min(1).max(1_000),
  OTEL_TRACES_EXPORTER: exporter.default("none"),
  OTEL_METRICS_EXPORTER: exporter.default("none"),
});

export type Config = z.infer<typeof configSchema>;

/** The only settings this process may receive. Used to keep other credentials out of it. */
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
