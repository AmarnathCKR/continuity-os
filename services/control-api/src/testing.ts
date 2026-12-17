import {
  AggregationTemporality,
  InMemoryMetricExporter,
  PeriodicExportingMetricReader,
} from "@opentelemetry/sdk-metrics";
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from "@opentelemetry/sdk-trace";
import { type App, buildApp } from "./app.ts";
import { type Config, loadConfig } from "./config.ts";
import { createTelemetry } from "./telemetry.ts";

export const TEST_ENV: Readonly<Record<string, string>> = {
  APP_ENV: "test",
  APP_VERSION: "0.0.0-test",
  LOG_LEVEL: "info",
  CONTROL_API_HOST: "127.0.0.1",
  CONTROL_API_PORT: "8080",
  CONTROL_API_BASE_PATH: "/api/v1",
  REQUEST_TIMEOUT_MS: "2000",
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
    logStream: { write: (line) => void lines.push(line) },
  });
  addRoutes?.(app);
  await app.ready();

  return {
    app,
    spans: () => spans.getFinishedSpans(),
    rawLogs: () => lines.join(""),
    logs: () =>
      lines.map((line) => JSON.parse(line) as Record<string, unknown>),
    async durations(): Promise<MetricPoint[]> {
      metrics.reset();
      await reader.forceFlush();
      return metrics
        .getMetrics()
        .flatMap((resource) => resource.scopeMetrics)
        .flatMap((scope) => scope.metrics)
        .flatMap((metric) =>
          metric.dataPoints.map((point) => ({
            name: metric.descriptor.name,
            attributes: { ...point.attributes },
            count: (point.value as { count: number }).count,
          })),
        );
    },
    async close() {
      await app.close();
      await telemetry.shutdown();
    },
  };
}
