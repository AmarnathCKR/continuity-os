import { context, type Meter, type Tracer } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { resourceFromAttributes } from "@opentelemetry/resources";
import {
  ConsoleMetricExporter,
  type IMetricReader,
  MeterProvider,
  PeriodicExportingMetricReader,
} from "@opentelemetry/sdk-metrics";
import {
  BatchSpanProcessor,
  ConsoleSpanExporter,
  type SpanProcessor,
  TracerProvider,
} from "@opentelemetry/sdk-trace";
import type { Config } from "./config.ts";

// Context lookup is process-wide, so this must be registered only once.
context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());

export interface Telemetry {
  readonly tracer: Tracer;
  readonly meter: Meter;
  shutdown(): Promise<void>;
}

/** Nothing is exported unless configured: no collector runs locally yet (ADR-0003). */
export function createTelemetry(
  config: Config,
  overrides: {
    spanProcessors?: SpanProcessor[];
    metricReaders?: IMetricReader[];
  } = {},
): Telemetry {
  const resource = resourceFromAttributes({
    "service.namespace": "continuityos",
    "service.name": "control-api",
    "service.version": config.APP_VERSION,
    "deployment.environment.name": config.APP_ENV,
  });
  const tracerProvider = new TracerProvider({
    resource,
    spanProcessors:
      overrides.spanProcessors ??
      (config.OTEL_TRACES_EXPORTER === "console"
        ? [new BatchSpanProcessor({ exporter: new ConsoleSpanExporter() })]
        : []),
  });
  const meterProvider = new MeterProvider({
    resource,
    readers:
      overrides.metricReaders ??
      (config.OTEL_METRICS_EXPORTER === "console"
        ? [
            new PeriodicExportingMetricReader({
              exporter: new ConsoleMetricExporter(),
            }),
          ]
        : []),
  });
  return {
    tracer: tracerProvider.getTracer("control-api"),
    meter: meterProvider.getMeter("control-api"),
    async shutdown() {
      await Promise.allSettled([
        tracerProvider.shutdown(),
        meterProvider.shutdown(),
      ]);
    },
  };
}
