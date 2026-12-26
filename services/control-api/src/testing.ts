import {
  AggregationTemporality,
  InMemoryMetricExporter,
  PeriodicExportingMetricReader,
} from "@opentelemetry/sdk-metrics";
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from "@opentelemetry/sdk-trace";
import { type App, buildApp, type Dependencies } from "./app.ts";
import { type Config, loadConfig } from "./config.ts";
import { TenantDatabase } from "./database.ts";
import { AppError } from "./errors.ts";
import { createTelemetry } from "./telemetry.ts";

export const TEST_ENV: Readonly<Record<string, string>> = {
  APP_ENV: "test",
  APP_VERSION: "0.0.0-test",
  LOG_LEVEL: "info",
  CONTROL_API_HOST: "127.0.0.1",
  CONTROL_API_PORT: "8080",
  CONTROL_API_BASE_PATH: "/api/v1",
  REQUEST_TIMEOUT_MS: "2000",
  DATABASE_URL: "postgresql://unused@localhost/unused",
  DB_POOL_MIN: "0",
  DB_POOL_MAX: "2",
  DB_STATEMENT_TIMEOUT_MS: "1000",
  OIDC_ISSUER_URL: "http://localhost:8081/realms/continuityos",
  OIDC_JWKS_URL: "http://localhost:8081/unused",
  OIDC_AUDIENCE: "continuityos-api",
  OIDC_CLIENT_ID: "continuityos-console",
  CURSOR_SIGNING_KEY: "test".padEnd(32, "-"),
  IDEMPOTENCY_KEY_RETENTION_HOURS: "24",
  INVITATION_TTL_HOURS: "72",
  AGENT_CREDENTIAL_TTL_DAYS: "90",
  TENANT_MAX_REGISTERED_SERVICES: "100",
  TENANT_MAX_ACTIVE_CONTRACTS: "100",
};

export interface MetricPoint {
  readonly name: string;
  readonly attributes: Record<string, unknown>;
  readonly count: number;
}

/** An app whose logs, spans and metrics stay in memory. */
export async function createTestApp(
  overrides: Record<string, string> = {},
  addRoutes?: (app: App) => void,
  dependencies: Partial<Dependencies> = {},
) {
  const config: Config = loadConfig({ ...TEST_ENV, ...overrides });
  const spans = new InMemorySpanExporter();
  const metrics = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
  const reader = new PeriodicExportingMetricReader({
    exporter: metrics,
    exportIntervalMillis: 60_000,
  });
  const telemetry = createTelemetry(config, {
    spanProcessors: [new SimpleSpanProcessor({ exporter: spans })],
    metricReaders: [reader],
  });
  const lines: string[] = [];
  const app = await buildApp({
    config,
    telemetry,
    dependencies: {
      checkReadiness: async () => {},
      verifyToken: () => Promise.reject(new AppError("UNAUTHENTICATED")),
      resolveUser: () => Promise.reject(new AppError("UNAUTHENTICATED")),
      // Connects only when queried. Tests that need data pass a real one.
      database: new TenantDatabase(config, {
        meter: telemetry.meter,
        onIdleError: () => {},
      }),
      ...dependencies,
    },
    logStream: { write: (line) => void lines.push(line) },
  });
  addRoutes?.(app);
  await app.ready();

  const collect = async () => {
    metrics.reset();
    await reader.forceFlush();
    return metrics
      .getMetrics()
      .flatMap((resource) => resource.scopeMetrics)
      .flatMap((scope) => scope.metrics)
      .flatMap((metric) =>
        metric.dataPoints.map((point) => ({
          name: metric.descriptor.name,
          attributes: { ...point.attributes } as Record<string, unknown>,
          value: point.value as unknown,
        })),
      );
  };

  return {
    app,
    spans: () => spans.getFinishedSpans(),
    rawLogs: () => lines.join(""),
    logs: () =>
      lines.map((line) => JSON.parse(line) as Record<string, unknown>),
    telemetry,
    async durations(): Promise<MetricPoint[]> {
      return (await collect())
        .filter(({ name }) => name === "http.server.request.duration")
        .map(({ value, ...point }) => ({
          ...point,
          count: (value as { count: number }).count,
        }));
    },
    /** Gauge and counter values, keyed by name and connection state. */
    async metricValues(): Promise<Record<string, unknown>> {
      return Object.fromEntries(
        (await collect()).map(({ name, attributes, value }) => {
          const state = attributes["db.client.connection.state"];
          return [state ? `${name}/${state}` : name, value];
        }),
      );
    },
    async close() {
      await app.close();
      await telemetry.shutdown();
    },
  };
}
