package ingest

import (
	"context"
	"errors"

	"github.com/AmarnathCKR/continuity-os/services/ingestion-gateway/internal/envelope"
	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/metric"
	"go.opentelemetry.io/otel/metric/noop"
)

// metrics count the events of processed requests (PROJECT_SPEC.md, section 17.1). Their attributes are
// fixed values: never an organization, credential, event ID or path. The gateway package counts requests.
type metrics struct {
	events metric.Int64Counter
	bytes  metric.Int64Histogram
}

func newMetrics(meter metric.Meter) (*metrics, error) {
	if meter == nil {
		meter = noop.NewMeterProvider().Meter("")
	}
	events, eventsErr := meter.Int64Counter("continuity_ingest_events_total",
		metric.WithDescription("Events in processed requests, by status and rejection code."),
		metric.WithUnit("{event}"))
	bytes, bytesErr := meter.Int64Histogram("continuity_ingest_event_bytes",
		metric.WithDescription("Size of each event in processed requests, as sent."),
		metric.WithUnit("By"),
		metric.WithExplicitBucketBoundaries(256, 1<<10, 4<<10, 16<<10, 64<<10, 256<<10, 1<<20))
	return &metrics{events, bytes}, errors.Join(eventsErr, bytesErr)
}

func (m *metrics) record(ctx context.Context, results []envelope.Result, r Response) {
	counts := map[[2]string]int64{}
	for i, item := range r.Items {
		counts[[2]string{item.Status, item.Code}]++
		m.bytes.Record(ctx, int64(results[i].Size))
	}
	for key, n := range counts {
		m.events.Add(ctx, n, metric.WithAttributes(
			attribute.String("status", key[0]), attribute.String("code", key[1])))
	}
}
