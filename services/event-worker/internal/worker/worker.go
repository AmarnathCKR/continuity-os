package worker

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"runtime"
	"strings"
	"time"

	"github.com/AmarnathCKR/continuity-os/services/event-worker/internal/config"
	"github.com/AmarnathCKR/continuity-os/services/internal/platform/broker"
	"github.com/AmarnathCKR/continuity-os/services/internal/platform/logging"
	"github.com/AmarnathCKR/continuity-os/services/internal/platform/postgres"
	"github.com/AmarnathCKR/continuity-os/services/internal/platform/retry"
	"github.com/jackc/pgx/v5"
	"go.opentelemetry.io/otel/metric"
	sdkmetric "go.opentelemetry.io/otel/sdk/metric"
)

// Intervals are the worker's waits. Tests shorten them.
type Intervals struct {
	// How often the backlog is measured.
	Backlog time.Duration
	// The waits between attempts at a message, and while Kafka or PostgreSQL is unavailable: the first, doubling to
	// the longest.
	FirstBackoff, LongestBackoff time.Duration
}

var defaultIntervals = Intervals{
	Backlog: 10 * time.Second, FirstBackoff: 500 * time.Millisecond, LongestBackoff: 10 * time.Second,
}

// attemptTimeout bounds one attempt at a message, connecting included. An attempt goes on after a shutdown begins.
const attemptTimeout = 10 * time.Second

// Options are what main, or a test, provides.
type Options struct {
	// Reads a setting; os.LookupEnv outside tests.
	Lookup func(string) (string, bool)
	Output io.Writer
	// Optional. Joins the consumer group; Kafka's by default. Called again after a stream failed.
	Open func(context.Context, config.Config) (Stream, error)
	// Optional. Without one nothing is exported (ADR-0007, section 1).
	MeterProvider metric.MeterProvider
	// Optional. The defaults outside tests.
	Intervals *Intervals

	// Called before each attempt's transaction. Only this package's tests can set it, to panic or to crash.
	before func(Message)
}

type worker struct {
	cfg       config.Config
	log       *slog.Logger
	metrics   *metrics
	open      func(context.Context, config.Config) (Stream, error)
	intervals Intervals
	before    func(Message)
	// Nil after it was lost, until the next attempt.
	conn *pgx.Conn
}

// Run handles messages until ctx ends. It returns an error if the worker must not run: a wrong setting, an unsafe
// database session, or a database it cannot reach at first. Later failures are retried.
func Run(ctx context.Context, opts Options) error {
	cfg, err := config.Load(opts.Lookup)
	if err != nil {
		return err
	}
	provider := opts.MeterProvider
	if provider == nil {
		provider = sdkmetric.NewMeterProvider()
	}
	m, err := newMetrics(provider.Meter("continuityos/worker"), cfg.DeadLetterTopic)
	if err != nil {
		return fmt.Errorf("cannot create the metrics: %w", err)
	}
	w := &worker{
		cfg: cfg, metrics: m,
		log:  logging.New("worker", cfg.AppVersion, cfg.AppEnv, cfg.LogLevel, opts.Output),
		open: opts.Open, intervals: defaultIntervals, before: opts.before,
	}
	if opts.Intervals != nil {
		w.intervals = *opts.Intervals
	}
	if w.open == nil {
		w.open = func(ctx context.Context, cfg config.Config) (Stream, error) {
			return OpenKafka(ctx, cfg, KafkaOptions{})
		}
	}

	if w.conn, err = connect(ctx, cfg.DatabaseURL); err != nil {
		var unsafe *postgres.UnsafeSessionError
		if errors.As(err, &unsafe) {
			return unsafe
		}
		return fmt.Errorf("cannot connect to PostgreSQL (%s). Is it running? See `make infra-up`", postgres.Describe(err))
	}
	defer w.disconnect()
	w.log.Info("worker started", slog.String("topic", cfg.EventsTopic), slog.String("group", cfg.ConsumerGroup))
	wait := retry.Backoff{First: w.intervals.FirstBackoff, Longest: w.intervals.LongestBackoff}
	for {
		err := w.session(ctx, &wait)
		// A role changed while the worker runs is refused, as at startup.
		var unsafe *postgres.UnsafeSessionError
		if errors.As(err, &unsafe) {
			return unsafe
		}
		if ctx.Err() != nil {
			w.log.Info("worker stopped")
			return nil
		}
		next := wait.Next()
		w.log.Warn("the stream failed; it is read again from the committed offsets",
			slog.String("broker_error", broker.Describe(err)), slog.Int64("retry_in_ms", next.Milliseconds()))
		retry.Sleep(ctx, next)
	}
}

func (w *worker) disconnect() {
	if w.conn != nil {
		closeConn(w.conn)
		w.conn = nil
	}
}

// session joins the group and handles messages, until ctx ends, the stream fails or the worker must stop.
func (w *worker) session(ctx context.Context, wait *retry.Backoff) error {
	stream, err := w.open(ctx, w.cfg)
	if err != nil {
		return err
	}
	defer stream.Close()
	defer w.measure(ctx, stream)()
	w.log.Info("reading the stream")
	for {
		messages, err := stream.Poll(ctx)
		if err != nil {
			return err
		}
		for _, m := range messages {
			if ctx.Err() != nil {
				return ctx.Err()
			}
			if err := w.handle(ctx, stream, m); err != nil {
				return err
			}
			// Before the next message, so that the committed offset is always the next one to process. A shutdown does
			// not interrupt it: the message is done, and would only be read again.
			if err := stream.Commit(ctx, m); err != nil {
				return err
			}
			wait.Reset()
		}
	}
}

// measure reads the backlog at intervals, apart from the messages, so that it also shows a worker that is stuck on
// one. The function it returns ends that.
func (w *worker) measure(ctx context.Context, stream Stream) (stop func()) {
	ctx, cancel := context.WithCancel(ctx)
	done := make(chan struct{})
	go func() {
		defer close(done)
		for {
			if retry.Sleep(ctx, w.intervals.Backlog); ctx.Err() != nil {
				return
			}
			b, err := stream.Backlog(ctx)
			switch {
			case err == nil:
				w.metrics.setBacklog(&b)
			case ctx.Err() == nil:
				w.metrics.setBacklog(nil)
				w.log.Warn("the backlog could not be measured", slog.String("broker_error", broker.Describe(err)))
			}
		}
	}()
	return func() { cancel(); <-done; w.metrics.setBacklog(nil) }
}

// progress is what is known of a message between attempts.
type progress struct {
	// Whether this start at the message is in consumer_attempts.
	counted bool
	// Whether an attempt ended in a transient error and the starts before it, which no longer count, are still there.
	interrupted bool
}

// handle processes one message to its end: applied, a repeat, or dead-lettered. It returns an error only if the message
// must not be committed: ctx ended, or the worker must stop.
func (w *worker) handle(ctx context.Context, stream Stream, m Message) error {
	where := []any{slog.Int("partition", int(m.Partition)), slog.Int64("offset", m.Offset)}
	wait := retry.Backoff{First: w.intervals.FirstBackoff, Longest: w.intervals.LongestBackoff}
	var p progress
	failures := 0
	for {
		err := w.attempt(ctx, m, &p)
		if err == nil {
			return nil
		}
		var unsafe *postgres.UnsafeSessionError
		if errors.As(err, &unsafe) {
			return unsafe
		}
		var condemned *permanentError
		if errors.As(err, &condemned) {
			attempts := failures + 1
			if condemned.Reason == ReasonCrashLoop {
				attempts = w.cfg.MaxAttempts
			}
			return w.deadLetter(ctx, stream, m, condemned, attempts)
		}
		next := wait.Next()
		attributes := append(where, slog.String("error", describe(err)), slog.Int64("retry_in_ms", next.Milliseconds()))
		if w.isTransient(err) {
			// At once, not at the next attempt: if the worker stops before that, this start would look like a crash.
			p.interrupted = m.First && !w.forgetStarts(ctx, m)
			p.counted = false
			w.log.Warn("the database is unavailable", attributes...)
		} else {
			failures++
			if failures >= w.cfg.MaxAttempts {
				return w.deadLetter(ctx, stream, m, &permanentError{Reason: ReasonFailed,
					Text: "it kept failing; the last time: " + describe(err)}, failures)
			}
			w.log.Warn("a message could not be processed", append(attributes, slog.Int("attempts", failures))...)
		}
		if retry.Sleep(ctx, next); ctx.Err() != nil {
			return ctx.Err()
		}
	}
}

// forgetStarts sets the count of starts at the message to zero, if PostgreSQL can be reached again. A shutdown does
// not interrupt it.
func (w *worker) forgetStarts(ctx context.Context, m Message) bool {
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), connectTimeout)
	defer cancel()
	if err := w.reconnect(ctx); err != nil {
		return false
	}
	_, err := w.conn.Exec(ctx, resetStarts, w.cfg.ConsumerGroup, w.cfg.EventsTopic, m.Partition, m.Offset, consumer)
	return err == nil
}

// reconnect makes sure there is a connection that was open when it was last used.
func (w *worker) reconnect(ctx context.Context) error {
	if w.conn != nil && !w.conn.IsClosed() {
		return nil
	}
	conn, err := connect(ctx, w.cfg.DatabaseURL)
	if err == nil {
		w.conn = conn
	}
	return err
}

// attempt tries a message once. A shutdown does not interrupt it.
func (w *worker) attempt(ctx context.Context, m Message, p *progress) (err error) {
	defer func() {
		if cause := recover(); cause != nil {
			// The connection may be in the middle of a statement.
			w.disconnect()
			err = &panicError{kind: fmt.Sprintf("%T", cause), at: panicOrigin()}
		}
	}()
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), attemptTimeout)
	defer cancel()
	if err := w.reconnect(ctx); err != nil {
		return outage(err)
	}
	if m.First && !p.counted {
		var starts int
		err := w.conn.QueryRow(ctx, countStart, w.cfg.ConsumerGroup, w.cfg.EventsTopic, m.Partition, m.Offset, p.interrupted,
			consumer).
			Scan(&starts)
		if sqlState(err) == "42501" {
			return w.refusal(ctx, outage(err))
		}
		if err != nil {
			// Whatever it is, it is not the message's fault.
			return outage(err)
		}
		p.counted = true
		// This start is one of them, and has not crashed.
		if starts > w.cfg.MaxAttempts {
			return &permanentError{Reason: ReasonCrashLoop, Text: "the worker kept crashing on it"}
		}
	}
	if m.UnreadableUntil > 0 {
		return &permanentError{Reason: ReasonInvalid,
			Text: fmt.Sprintf("a batch, up to offset %d, that expands too much to be read", m.UnreadableUntil-1)}
	}
	v, err := parse(m.Value)
	if err != nil {
		return &permanentError{Reason: ReasonInvalid, Text: err.Error()}
	}
	if w.before != nil {
		w.before(m)
	}
	e, applied, err := w.apply(ctx, m, v)
	if sqlState(err) == "42501" {
		return w.refusal(ctx, &permanentError{Reason: ReasonTenantRefused, Text: "row-level security refused it"})
	}
	if err != nil {
		return err
	}
	if applied {
		w.metrics.processed(ctx, time.Since(e.ReceivedAt.Time))
	}
	w.log.Debug("processed", slog.Bool("repeat", !applied), slog.String("record_id", e.RecordID))
	return nil
}

// refusal explains SQLSTATE 42501: a privilege that was taken away while the worker ran, which must stop the worker, or
// else otherwise.
func (w *worker) refusal(ctx context.Context, otherwise error) error {
	if err := checkGrants(ctx, w.conn); err != nil {
		return outage(err)
	}
	return otherwise
}

// outage marks an error as the database's, never the message's. An unsafe session stays recognizable in it.
func outage(err error) error { return fmt.Errorf("%w: %w", postgres.ErrUnavailable, err) }

// isTransient tells an outage from a failure that counts against the message (ADR-0007, section 7).
func (w *worker) isTransient(err error) bool {
	if errors.Is(err, postgres.ErrUnavailable) {
		return true
	}
	switch code := sqlState(err); {
	case strings.HasPrefix(code, "08"), strings.HasPrefix(code, "53"), code == "57P01", code == "57P02", code == "57P03":
		return true
	}
	// A lost connection, or a deadline, after which pgx closes it. A panic closes it too, but counts.
	var panicked *panicError
	return !errors.As(err, &panicked) && (w.conn == nil || w.conn.IsClosed())
}

// deadLetter puts a message on the dead-letter topic, however long that takes: until then its offset must not move.
func (w *worker) deadLetter(ctx context.Context, stream Stream, m Message, verdict *permanentError, attempts int) error {
	key, value := m.Key, m.Value
	headers := w.deadLetterHeaders(m, verdict, attempts, time.Now())
	wait := retry.Backoff{First: w.intervals.FirstBackoff, Longest: w.intervals.LongestBackoff}
	where := []any{slog.Int("partition", int(m.Partition)), slog.Int64("offset", m.Offset), slog.String("reason", verdict.Reason)}
	for {
		err := stream.DeadLetter(context.WithoutCancel(ctx), key, value, headers)
		if err == nil {
			w.log.Error("a message was sent to the dead-letter topic", append(where, slog.String("detail", verdict.Text),
				slog.Int("attempts", attempts))...)
			return nil
		}
		if broker.IsRejected(err) && (key != nil || value != nil) {
			// It fits on its own topic, but not with these headers, or not as compressed here. The headers still say where
			// it is, and holding up the partition for it would stop every organization's summaries.
			headers = append(headers, Header{headerOmitted, fmt.Sprint(len(key) + len(value))})
			key, value = nil, nil
			continue
		}
		next := wait.Next()
		w.log.Warn("a dead letter could not be sent", append(where, slog.String("broker_error", broker.Describe(err)),
			slog.Int64("retry_in_ms", next.Milliseconds()))...)
		if retry.Sleep(ctx, next); ctx.Err() != nil {
			return ctx.Err()
		}
	}
}

// panicError is a recovered panic. It holds the panic's type and place, never its value, which can quote an event.
type panicError struct{ kind, at string }

func (e *panicError) Error() string { return "panic (" + e.kind + ") at " + e.at }

// panicOrigin finds the function that panicked, when called from the deferred function that recovered.
func panicOrigin() string {
	pcs := make([]uintptr, 32)
	frames := runtime.CallersFrames(pcs[:runtime.Callers(3, pcs)])
	for {
		frame, more := frames.Next()
		if frame.Function != "" && !strings.HasPrefix(frame.Function, "runtime.") {
			return fmt.Sprintf("%s:%d", frame.Function, frame.Line)
		}
		if !more {
			return "an unknown place"
		}
	}
}

// describe names a failure safely for the log and for a dead letter's headers.
func describe(err error) string {
	var panicked *panicError
	switch {
	case errors.As(err, &panicked):
		return panicked.Error()
	case sqlState(err) != "" || errors.Is(err, postgres.ErrUnavailable) || errors.Is(err, context.DeadlineExceeded):
		return postgres.Describe(err)
	default:
		return "an unexpected error"
	}
}
