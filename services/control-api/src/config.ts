import { z } from "zod";

const milliseconds = z.coerce.number().int().min(100).max(120_000);

function isPostgresUrl(value: string): boolean {
  return (
    URL.canParse(value) && /^postgres(?:ql)?:$/.test(new URL(value).protocol)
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
