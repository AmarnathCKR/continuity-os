package gateway

import (
	"context"
	"errors"
	"time"

	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/metric"
	"go.opentelemetry.io/otel/metric/noop"
)

// metrics count every request to the ingestion route, including those refused before the Ingester
// (PROJECT_SPEC.md, section 17.1). Their attributes are fixed values: never an ID or anything a client sent.
type metrics struct {
	requests metric.Int64Counter
	duration metric.Float64Histogram
}

func newMetrics(meter metric.Meter) (*metrics, error) {
	if meter == nil {
		meter = noop.NewMeterProvider().Meter("")
	}
	requests, requestsErr := meter.Int64Counter("continuity_ingest_requests_total",
		metric.WithDescription("Requests to the ingestion route, by result and cause."),
		metric.WithUnit("{request}"))
	duration, durationErr := meter.Float64Histogram("continuity_ingest_request_duration_seconds",
		metric.WithDescription("Time to answer a request to the ingestion route."),
		metric.WithUnit("s"),
		metric.WithExplicitBucketBoundaries(0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10))
	return &metrics{requests, duration}, errors.Join(requestsErr, durationErr)
}

func (m *metrics) record(ex *exchange, elapsed time.Duration) {
	result := string(ex.code)
	switch {
	case result != "":
	case ex.cause != "":
		// Aborted, or a panic after the answer: neither has a code.
		result = ex.cause
	default:
		result = "ok"
	}
	ctx := context.Background()
	m.requests.Add(ctx, 1, metric.WithAttributes(
		attribute.String("result", result), attribute.String("cause", ex.cause)))
	m.duration.Record(ctx, elapsed.Seconds(), metric.WithAttributes(attribute.String("result", result)))
}
