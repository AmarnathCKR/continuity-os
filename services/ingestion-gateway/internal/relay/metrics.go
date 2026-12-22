package relay

import (
	"context"
	"errors"
	"sync"

	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/metric"
)

// metrics show the queue and what became of its rows. No attribute holds an organization or record.
type metrics struct {
	results metric.Int64Counter

	mu      sync.Mutex
	leading bool
	backlog backlog
}

func newMetrics(meter metric.Meter) (*metrics, error) {
	m := &metrics{}
	var errs [5]error
	m.results, errs[0] = meter.Int64Counter("continuity_outbox_events_total",
		metric.WithDescription("Queue rows by result: published, failed for a reason of their own, or parked."),
		metric.WithUnit("{event}"))
	var waiting, parked metric.Int64ObservableGauge
	var oldest metric.Float64ObservableGauge
	waiting, errs[1] = meter.Int64ObservableGauge("continuity_outbox_waiting_events",
		metric.WithDescription("Events waiting to be published."), metric.WithUnit("{event}"))
	parked, errs[2] = meter.Int64ObservableGauge("continuity_outbox_parked_events",
		metric.WithDescription("Events that are skipped until an operator unparks them."), metric.WithUnit("{event}"))
	oldest, errs[3] = meter.Float64ObservableGauge("continuity_outbox_oldest_event_age_seconds",
		metric.WithDescription("Age of the oldest event waiting to be published."), metric.WithUnit("s"))
	if err := errors.Join(errs[:]...); err != nil {
		return nil, err
	}
	// Only the active relay reports the queue, so standbys do not report old numbers.
	_, err := meter.RegisterCallback(func(_ context.Context, o metric.Observer) error {
		m.mu.Lock()
		defer m.mu.Unlock()
		if m.leading {
			o.ObserveInt64(waiting, m.backlog.Waiting)
			o.ObserveInt64(parked, m.backlog.Parked)
			o.ObserveFloat64(oldest, m.backlog.OldestSeconds)
		}
		return nil
	}, waiting, parked, oldest)
	return m, err
}

func (m *metrics) setLeading(leading bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.leading, m.backlog = leading, backlog{}
}

func (m *metrics) setBacklog(b backlog) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.backlog = b
}

func (m *metrics) published(ctx context.Context, n int) {
	if n > 0 {
		m.results.Add(ctx, int64(n), metric.WithAttributes(attribute.String("result", "published")))
	}
}

func (m *metrics) failed(ctx context.Context, parked bool) {
	result := "failed"
	if parked {
		result = "parked"
	}
	m.results.Add(ctx, 1, metric.WithAttributes(attribute.String("result", result)))
}
