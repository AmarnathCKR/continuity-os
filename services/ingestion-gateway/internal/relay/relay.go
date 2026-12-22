package relay

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"time"

	"github.com/AmarnathCKR/continuity-os/services/ingestion-gateway/internal/config"
	"github.com/AmarnathCKR/continuity-os/services/ingestion-gateway/internal/database"
	"github.com/AmarnathCKR/continuity-os/services/ingestion-gateway/internal/logging"
	"github.com/jackc/pgx/v5"
	"go.opentelemetry.io/otel/metric"
	sdkmetric "go.opentelemetry.io/otel/sdk/metric"
)

// Intervals are the relay's waits apart from its settings. Tests shorten them.
type Intervals struct {
	// How often a standby asks for the leadership.
	Standby time.Duration
	// How often the backlog is counted.
	Backlog time.Duration
	// The waits between attempts while Kafka or PostgreSQL is unavailable: the first, doubling to the longest.
	FirstBackoff, LongestBackoff time.Duration
}

var defaultIntervals = Intervals{
	Standby: time.Second, Backlog: 10 * time.Second,
	FirstBackoff: 500 * time.Millisecond, LongestBackoff: 10 * time.Second,
}

// Options are what main, or a test, provides.
type Options struct {
	// Reads a setting; os.LookupEnv outside tests.
	Lookup func(string) (string, bool)
	Output io.Writer
	// Optional. Makes the publisher; Kafka's by default. Called again after a broker failure.
	NewPublisher func() (Publisher, error)
	// Optional. Without one nothing is exported (ADR-0007, section 1).
	MeterProvider metric.MeterProvider
	// Optional. The defaults outside tests.
	Intervals *Intervals
}

type relay struct {
	cfg          config.Relay
	log          *slog.Logger
	metrics      *metrics
	newPublisher func() (Publisher, error)
	intervals    Intervals
	// Nil until the first claim, and after a broker failure.
	publisher Publisher
}

// Run publishes the outbox until ctx ends. It returns an error if the relay must not start: a wrong setting, an
// unsafe database session, or a database it cannot reach at first. Later failures are retried.
func Run(ctx context.Context, opts Options) error {
	cfg, err := config.LoadRelay(opts.Lookup)
	if err != nil {
		return err
	}
	provider := opts.MeterProvider
	if provider == nil {
		provider = sdkmetric.NewMeterProvider()
	}
	m, err := newMetrics(provider.Meter("continuityos/relay"))
	if err != nil {
		return fmt.Errorf("cannot create the metrics: %w", err)
	}
	r := &relay{
		cfg: cfg, metrics: m,
		log:          logging.New("relay", cfg.AppVersion, cfg.AppEnv, cfg.LogLevel, opts.Output),
		newPublisher: opts.NewPublisher,
		intervals:    defaultIntervals,
	}
	if opts.Intervals != nil {
		r.intervals = *opts.Intervals
	}
	if r.newPublisher == nil {
		r.newPublisher = func() (Publisher, error) {
			return NewKafkaPublisher(cfg.Brokers, cfg.ClientID, cfg.Topic, nil)
		}
	}
	defer r.closePublisher()

	conn, err := connect(ctx, cfg.DatabaseURL, cfg.ProduceTimeout)
	if err != nil {
		var unsafe *database.UnsafeSessionError
		if errors.As(err, &unsafe) {
			return unsafe
		}
		return fmt.Errorf("cannot connect to PostgreSQL (%s). Is it running? See `make infra-up`", database.Describe(err))
	}
	r.log.Info("relay started", slog.String("topic", cfg.Topic))
	retry := backoff{first: r.intervals.FirstBackoff, longest: r.intervals.LongestBackoff}
	for {
		err := r.session(ctx, conn, &retry)
		closeConn(conn)
		r.metrics.setLeading(false)
		for err != nil && ctx.Err() == nil {
			wait := retry.wait()
			r.log.Warn("the database is unavailable", slog.String("db_error", database.Describe(err)),
				slog.Int64("retry_in_ms", wait.Milliseconds()))
			sleep(ctx, wait)
			conn, err = connect(ctx, cfg.DatabaseURL, cfg.ProduceTimeout)
			// A role changed while the relay runs is refused, as at startup.
			var unsafe *database.UnsafeSessionError
			if errors.As(err, &unsafe) {
				return unsafe
			}
		}
		if ctx.Err() != nil {
			if err == nil && !conn.IsClosed() {
				closeConn(conn)
			}
			r.log.Info("relay stopped")
			return nil
		}
	}
}

// session waits for the leadership and then drains the queue, until ctx ends or the connection fails.
func (r *relay) session(ctx context.Context, conn *pgx.Conn, databaseRetry *backoff) error {
	for standby := false; ; standby = true {
		leading, err := lead(ctx, conn)
		if err != nil {
			return err
		}
		if leading {
			break
		}
		if !standby {
			r.log.Info("standing by: another relay is active")
		}
		if sleep(ctx, r.intervals.Standby); ctx.Err() != nil {
			return nil
		}
	}
	r.log.Info("leading")
	r.metrics.setLeading(true)

	brokerRetry := backoff{first: r.intervals.FirstBackoff, longest: r.intervals.LongestBackoff}
	var unavailableSince, counted time.Time
	for ctx.Err() == nil {
		// A shutdown lets the claim finish: it is bounded, and stopping halfway would publish its rows twice.
		result, err := r.publishClaim(context.WithoutCancel(ctx), conn)
		if err != nil {
			return err
		}
		databaseRetry.reset()
		// After a claim, so that however long the count takes, the queue keeps draining.
		if time.Since(counted) >= r.intervals.Backlog {
			b, ok, err := queryBacklog(ctx, conn, backlogTimeout)
			switch {
			case err != nil:
				return err
			case ok:
				r.metrics.setBacklog(b)
			default:
				r.log.Warn("the backlog could not be counted in time")
			}
			counted = time.Now()
		}
		wait := r.cfg.PollInterval
		switch {
		case result.unavailable != nil:
			// The client may still hold messages it cannot give up on. A new one starts clean.
			r.closePublisher()
			if unavailableSince.IsZero() {
				unavailableSince = time.Now()
			}
			wait = brokerRetry.wait()
			r.log.Warn("Kafka is unavailable; events stay queued",
				slog.String("broker_error", describe(result.unavailable)),
				slog.Int("published", result.published), slog.Int64("retry_in_ms", wait.Milliseconds()))
		case result.published > 0:
			if !unavailableSince.IsZero() {
				r.log.Info("Kafka is available again",
					slog.Int64("unavailable_ms", time.Since(unavailableSince).Milliseconds()))
				unavailableSince = time.Time{}
			}
			brokerRetry.reset()
			r.log.Debug("published", slog.Int("published", result.published))
		}
		if result.unavailable == nil && result.claimed == r.cfg.BatchSize {
			// More rows are waiting.
			continue
		}
		sleep(ctx, wait)
	}
	return nil
}

// claimResult is what became of one claim.
type claimResult struct {
	claimed, published int
	// Set if the broker left a message unconfirmed.
	unavailable error
}

// publishClaim publishes the next rows and records what became of them, in one transaction. Rows without a
// confirmation stay as they were.
func (r *relay) publishClaim(ctx context.Context, conn *pgx.Conn) (claimResult, error) {
	var result claimResult
	var failures []failure
	reasons := map[string]string{}
	ctx, cancel := context.WithTimeout(ctx, longestTransaction)
	defer cancel()
	err := pgx.BeginFunc(ctx, conn, func(tx pgx.Tx) error {
		events, err := claim(ctx, tx, r.cfg.BatchSize)
		if err != nil || len(events) == 0 {
			return err
		}
		result.claimed = len(events)

		var messages []Message
		var rejected []string
		reject := func(recordID string, err *RejectedError) {
			rejected = append(rejected, recordID)
			reasons[recordID] = err.Reason
		}
		for _, e := range events {
			message, err := e.message()
			var own *RejectedError
			if errors.As(err, &own) {
				reject(e.RecordID, own)
				continue
			}
			messages = append(messages, message)
		}

		var published []string
		for i, err := range r.publish(ctx, messages) {
			var own *RejectedError
			switch {
			case err == nil:
				published = append(published, messages[i].RecordID)
			case errors.As(err, &own):
				reject(messages[i].RecordID, own)
			default:
				result.unavailable = err
			}
		}
		if len(published) > 0 {
			if _, err := tx.Exec(ctx, deletePublished, published); err != nil {
				return err
			}
		}
		result.published = len(published)
		if len(rejected) > 0 {
			failures, err = countFailures(ctx, tx, rejected, r.cfg.MaxAttempts)
		}
		return err
	})
	if err != nil {
		return claimResult{}, err
	}
	r.metrics.published(ctx, result.published)
	r.report(ctx, failures, reasons)
	return result, nil
}

// publish hands the messages to Kafka and waits at most ProduceTimeout.
func (r *relay) publish(ctx context.Context, messages []Message) []error {
	if len(messages) == 0 {
		return nil
	}
	if r.publisher == nil {
		publisher, err := r.newPublisher()
		if err != nil {
			results := make([]error, len(messages))
			for i := range results {
				results[i] = err
			}
			return results
		}
		r.publisher = publisher
	}
	ctx, cancel := context.WithTimeout(ctx, r.cfg.ProduceTimeout)
	defer cancel()
	return r.publisher.Publish(ctx, messages)
}

func (r *relay) closePublisher() {
	if r.publisher != nil {
		r.publisher.Close()
		r.publisher = nil
	}
}

// report logs rows that failed for a reason of their own. Record IDs are ContinuityOS's own, so they are safe to
// log; the event's ID, source and correlation ID are the producer's and are not.
func (r *relay) report(ctx context.Context, failures []failure, reasons map[string]string) {
	for _, f := range failures {
		level, message := slog.LevelWarn, "an event could not be published"
		if f.Parked {
			level, message = slog.LevelError, "an event was parked: it is skipped until an operator unparks it"
		}
		r.log.LogAttrs(ctx, level, message, slog.String("record_id", f.RecordID), slog.String("tenant_id", f.TenantID),
			slog.String("reason", reasons[f.RecordID]), slog.Int("attempts", f.Attempts))
		r.metrics.failed(ctx, f.Parked)
	}
}

// sleep waits, or returns early when ctx ends.
func sleep(ctx context.Context, d time.Duration) {
	timer := time.NewTimer(d)
	defer timer.Stop()
	select {
	case <-timer.C:
	case <-ctx.Done():
	}
}
