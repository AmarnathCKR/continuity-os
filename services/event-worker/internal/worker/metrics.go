package worker

import (
	"context"
	"errors"
	"sync"
	"time"

	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/metric"
)

// metrics show how far the summaries are behind. No attribute holds an organization, a record or a producer's text.
type metrics struct {
	processingLag metric.Float64Histogram

	mu sync.Mutex
	// Nil while Kafka does not answer, so that no old number is reported.
	backlog *Backlog
}

func newMetrics(meter metric.Meter, deadLetterTopic string) (*metrics, error) {
	m := &metrics{}
	var errs [3]error
	m.processingLag, errs[0] = meter.Float64Histogram("continuity_event_processing_lag_seconds",
		metric.WithDescription("Time from receiving an event to adding it to its correlation's summary."), metric.WithUnit("s"),
		metric.WithExplicitBucketBoundaries(.05, .1, .25, .5, 1, 2.5, 5, 10, 30, 60, 300, 1800, 3600, 21600, 86400))
	var groupLag, deadLetters metric.Int64ObservableGauge
	groupLag, errs[1] = meter.Int64ObservableGauge("continuity_consumer_group_lag_messages",
		metric.WithDescription("Messages after the group's committed offset, for each partition this worker reads."),
		metric.WithUnit("{message}"))
	deadLetters, errs[2] = meter.Int64ObservableGauge("continuity_dead_letter_events",
		metric.WithDescription("Messages held on the dead-letter topic."), metric.WithUnit("{event}"))
	if err := errors.Join(errs[:]...); err != nil {
		return nil, err
	}
	_, err := meter.RegisterCallback(func(_ context.Context, o metric.Observer) error {
		m.mu.Lock()
		defer m.mu.Unlock()
		if m.backlog == nil {
			return nil
		}
		for partition, messages := range m.backlog.Lag {
			o.ObserveInt64(groupLag, messages, metric.WithAttributes(attribute.Int("partition", int(partition))))
		}
		o.ObserveInt64(deadLetters, m.backlog.DeadLetters, metric.WithAttributes(attribute.String("stream", deadLetterTopic)))
		return nil
	}, groupLag, deadLetters)
	return m, err
}

func (m *metrics) setBacklog(b *Backlog) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.backlog = b
}

// processed records an event's lag. The gateway's clock set the receipt time, so a clock that is behind it must not
// give a negative lag.
func (m *metrics) processed(ctx context.Context, lag time.Duration) {
	m.processingLag.Record(ctx, max(0, lag.Seconds()))
}
