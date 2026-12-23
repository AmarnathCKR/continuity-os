package worker

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"log/slog"
	"math"
	"slices"
	"strings"
	"sync/atomic"
	"time"

	"github.com/AmarnathCKR/continuity-os/services/event-worker/internal/config"
	"github.com/AmarnathCKR/continuity-os/services/internal/platform/broker"
	"github.com/AmarnathCKR/continuity-os/services/internal/platform/logging"
	"github.com/twmb/franz-go/pkg/kgo"
)

// contentType marks a structured-mode CloudEvent, as on the relay's own messages.
const contentType = "application/cloudevents+json; charset=utf-8"

var reasons = []string{ReasonInvalid, ReasonUnknownRecord, ReasonMismatch, ReasonTenantRefused, ReasonFailed, ReasonCrashLoop}

// Selection says which dead letters to replay. The operator always gives both ends.
type Selection struct {
	// By offset on the dead-letter topic, both included.
	From, To int64
	// By the time Kafka stored them: from Since, and before Until. Zero if the offsets are used.
	Since, Until time.Time
	// Optional. Only dead letters with this reason code.
	Reason string
	// Report what would be replayed, and send nothing.
	DryRun bool
}

const replayUsage = "give the range as FROM and TO (offsets, both included), or as SINCE and UNTIL (times such as " +
	"2026-12-23T09:00:00Z), and optionally REASON and DRY_RUN=1"

// ParseSelection reads the arguments of `worker dlq-replay`, which `make dlq-replay` passes.
func ParseSelection(args []string) (Selection, error) {
	var s Selection
	var since, until string
	flags := flag.NewFlagSet("dlq-replay", flag.ContinueOnError)
	flags.SetOutput(io.Discard)
	flags.Int64Var(&s.From, "from", 0, "")
	flags.Int64Var(&s.To, "to", 0, "")
	flags.StringVar(&since, "since", "", "")
	flags.StringVar(&until, "until", "", "")
	flags.StringVar(&s.Reason, "reason", "", "")
	flags.BoolVar(&s.DryRun, "dry-run", false, "")
	if err := flags.Parse(args); err != nil {
		return Selection{}, fmt.Errorf("%w: %s", err, replayUsage)
	}
	var given []string
	flags.Visit(func(f *flag.Flag) {
		if f.Name != "reason" && f.Name != "dry-run" {
			given = append(given, f.Name)
		}
	})
	// Visit goes in alphabetical order.
	offsets, times := slices.Equal(given, []string{"from", "to"}), slices.Equal(given, []string{"since", "until"})
	switch {
	case flags.NArg() > 0 || !offsets && !times:
		return Selection{}, errors.New(replayUsage)
	case s.Reason != "" && !slices.Contains(reasons, s.Reason):
		return Selection{}, errors.New("REASON must be one of " + strings.Join(reasons, ", "))
	case offsets && (s.From < 0 || s.To < s.From):
		return Selection{}, errors.New("FROM must be 0 or more, and TO must not be before it")
	case offsets:
		// The offset after the last is needed as well.
		s.To = min(s.To, math.MaxInt64-1)
		return s, nil
	}
	var sinceErr, untilErr error
	s.Since, sinceErr = time.Parse(time.RFC3339Nano, since)
	s.Until, untilErr = time.Parse(time.RFC3339Nano, until)
	if sinceErr != nil || untilErr != nil || !s.Since.Before(s.Until) {
		return Selection{}, errors.New("SINCE and UNTIL must be times such as 2026-12-23T09:00:00Z, and SINCE must be the earlier one")
	}
	// To Kafka, a negative time is not a time.
	if s.Since.UnixMilli() < 0 {
		return Selection{}, errors.New("SINCE must not be before 1970")
	}
	return s, nil
}

// goingOn is the command that finishes a run which stopped before next. It repeats every option: without them, it would
// send what the operator left out, or turn a dry run into a real one.
func (s Selection) goingOn(next, last int64) string {
	command := fmt.Sprintf("make dlq-replay FROM=%d TO=%d", next, last)
	if s.Reason != "" {
		command += " REASON=" + s.Reason
	}
	if s.DryRun {
		command += " DRY_RUN=1"
	}
	return "To go on, run: " + command
}

// ReplayOptions are what main, or a test, provides.
type ReplayOptions struct {
	// Reads a setting; os.LookupEnv outside tests.
	Lookup func(string) (string, bool)
	Output io.Writer
	Kafka  KafkaOptions
}

// Replay copies dead letters back to the event topic (ADR-0007, section 7). It joins no consumer group and commits
// nothing, so every dead letter stays where it is and can be replayed again: the worker ignores what it has counted. A
// message that fails again becomes a new dead letter after the range, whose end is fixed before the first is sent.
func Replay(ctx context.Context, s Selection, opts ReplayOptions) error {
	cfg, err := config.LoadReplay(opts.Lookup)
	if err != nil {
		return err
	}
	remote := &atomic.Bool{}
	dial := opts.Kafka.dialer(remote)
	explain := func(err error) error {
		if remote.Load() {
			err = broker.ErrRemote
		}
		return fmt.Errorf("Kafka failed (%s). Is it running? See `make events-up`", broker.Describe(err))
	}
	finder, err := kgo.NewClient(kgo.SeedBrokers(cfg.Brokers...), kgo.ClientID(cfg.ClientID), kgo.Dialer(dial))
	if err != nil {
		return explain(err)
	}
	defer finder.Close()
	first, end, err := findRange(ctx, finder, cfg, s)
	var several *partitionsError
	if errors.As(err, &several) {
		return several
	}
	if err != nil {
		return explain(err)
	}

	out := &sender{brokers: cfg.Brokers, clientID: cfg.ClientID, topic: cfg.EventsTopic, dial: dial}
	defer out.close()
	r := &replay{selection: s, eventsTopic: cfg.EventsTopic, send: out.send,
		log: logging.New("dlq-replay", cfg.AppVersion, cfg.AppEnv, "info", opts.Output)}
	if s.Since.IsZero() && s.From < first {
		r.log.Warn("Kafka no longer has the first dead letters of the range", slog.Int64("first_offset", first))
	}
	if first >= end {
		r.log.Info("there are no dead letters in the range")
		return nil
	}
	r.log.Info("replaying dead letters", slog.Int64("from", first), slog.Int64("to", end-1), slog.String("reason", s.Reason),
		slog.Bool("dry_run", s.DryRun))
	next, err := readRange(ctx, cfg, dial, first, end, r)
	r.log.Info("finished", slog.Bool("complete", err == nil), slog.Bool("dry_run", s.DryRun), slog.Int("replayed", r.replayed),
		slog.Int("skipped", r.skipped), slog.Int("other_reasons", r.otherReasons))
	switch {
	case err == nil:
		return nil
	case ctx.Err() != nil:
		return errors.New("stopped. " + s.goingOn(next, end-1))
	default:
		return fmt.Errorf("%w. %s", explain(err), s.goingOn(next, end-1))
	}
}

// partitionsError means that an offset does not name one dead letter.
type partitionsError struct{ partitions int }

func (e *partitionsError) Error() string {
	return fmt.Sprintf("the dead-letter topic has %d partitions, and a range needs exactly one", e.partitions)
}

// findRange turns the selection into the offsets that Kafka has now: from first, and before end.
func findRange(ctx context.Context, client *kgo.Client, cfg config.Replay, s Selection) (first, end int64, err error) {
	ctx, cancel := context.WithTimeout(ctx, kafkaTimeout)
	defer cancel()
	partitions, err := topicPartitions(ctx, client, cfg.EventsTopic, cfg.DeadLetterTopic)
	if err != nil {
		return 0, 0, err
	}
	if found := partitions[cfg.DeadLetterTopic]; len(found) != 1 {
		return 0, 0, &partitionsError{len(found)}
	}
	find := func(timestamp int64) int64 {
		if err != nil {
			return 0
		}
		var found map[partitionOf]int64
		found, err = listOffsets(ctx, client, map[string][]int32{cfg.DeadLetterTopic: {0}}, timestamp)
		return found[partitionOf{cfg.DeadLetterTopic, 0}]
	}
	start, stop := find(earliest), find(latest)
	if s.Since.IsZero() {
		first, end = bounds(s.From, s.To+1, start, stop)
		return first, end, err
	}
	first, end = find(milliseconds(s.Since)), find(milliseconds(s.Until))
	// Kafka answers -1 if every message is older.
	if first < 0 {
		first = stop
	}
	if end < 0 {
		end = stop
	}
	first, end = bounds(first, end, start, stop)
	return first, end, err
}

// bounds keeps a range within what Kafka has.
func bounds(first, end, start, stop int64) (int64, int64) { return max(first, start), min(end, stop) }

// milliseconds rounds up, so that a message is never taken to be at or after a time that it is before.
func milliseconds(t time.Time) int64 { return t.Add(time.Millisecond - 1).UnixMilli() }

// readRange hands over each message from first and before end. After an error, next is the first message that was not
// handled.
func readRange(ctx context.Context, cfg config.Replay, dial broker.Dialer, first, end int64, r *replay) (next int64, err error) {
	for next = first; next < end; {
		next, err = readUntilError(ctx, cfg, dial, next, end, r)
		// Any local process can write a small batch that expands to any size. A client reads nothing after it.
		batch, tooLarge := errors.AsType[*kgo.ErrDecompressTooLarge](err)
		if !tooLarge {
			return next, err
		}
		after := min(batch.NextOffset, end)
		r.unreadable(next, after-1)
		next = after
	}
	return next, nil
}

func readUntilError(ctx context.Context, cfg config.Replay, dial broker.Dialer, first, end int64, r *replay) (next int64, err error) {
	next = first
	client, err := kgo.NewClient(kgo.SeedBrokers(cfg.Brokers...), kgo.ClientID(cfg.ClientID), kgo.Dialer(dial),
		kgo.ConsumePartitions(map[string]map[int32]kgo.Offset{cfg.DeadLetterTopic: {0: kgo.NewOffset().At(first)}}),
		// If retention deletes part of the range now, that must be said, not skipped.
		kgo.ConsumeResetOffset(kgo.NoResetOffset()),
		// Another program's transaction leaves markers on the topic, which would otherwise look like missing messages.
		kgo.KeepControlRecords(),
		kgo.MaxDecompressBatchBytes(maxExpandedBytes))
	if err != nil {
		return next, err
	}
	defer client.Close()
	for next < end {
		waiting, cancel := context.WithTimeout(ctx, kafkaTimeout)
		fetches := client.PollRecords(waiting, pollSize)
		cancel()
		for _, record := range fetches.Records() {
			if record.Offset >= end {
				return end, nil
			}
			if err := ctx.Err(); err != nil {
				return next, err
			}
			if !record.Attrs.IsControl() {
				if err := r.letter(ctx, record); err != nil {
					return next, err
				}
			}
			next = record.Offset + 1
		}
		if err := fetches.Err(); err != nil && next < end {
			return next, err
		}
	}
	return end, nil
}

// replay handles the dead letters of one run.
type replay struct {
	selection   Selection
	eventsTopic string
	send        func(context.Context, *kgo.Record) error
	log         *slog.Logger

	replayed, skipped, otherReasons int
}

// unreadable notes a batch, or the part of it in the range, that expands too much to be read.
func (r *replay) unreadable(first, last int64) {
	r.skipped += int(last - first + 1)
	r.log.Warn("skipped a batch that expands too much to be read; the worker did not write it",
		slog.Int64("from", first), slog.Int64("to", last))
}

// letter sends one dead letter's original message to the event topic. It returns an error only if Kafka did not confirm
// it. The log holds offsets, reason codes and record IDs, and nothing else that a message or its headers say.
func (r *replay) letter(ctx context.Context, record *kgo.Record) error {
	headers := map[string]string{}
	for _, h := range record.Headers {
		headers[h.Key] = string(h.Value)
	}
	at := slog.Int64("offset", record.Offset)
	skip := func(why string) error {
		r.skipped++
		r.log.Warn("skipped a dead letter", at, slog.String("why", why))
		return nil
	}
	reason := headers[headerReason]
	_, omitted := headers[headerOmitted]
	switch {
	case !slices.Contains(reasons, reason):
		return skip("it has no reason code, so the worker did not write it")
	case headers[headerTopic] != r.eventsTopic:
		return skip("it comes from another topic")
	case r.selection.Reason != "" && reason != r.selection.Reason:
		r.otherReasons++
		return nil
	case omitted || record.Value == nil && record.Key == nil:
		return skip("its content was left out; queue the event again instead")
	}
	attributes := []any{at, slog.String("reason", reason)}
	if v, err := parse(record.Value); err == nil {
		attributes = append(attributes, slog.String("record_id", v.RecordID))
	}
	if r.selection.DryRun {
		r.replayed++
		r.log.Info("would replay", attributes...)
		return nil
	}
	// A shutdown lets this one finish.
	err := r.send(context.WithoutCancel(ctx), &kgo.Record{Key: record.Key, Value: record.Value,
		Headers: []kgo.RecordHeader{{Key: "content-type", Value: []byte(contentType)}}})
	if broker.IsRejected(err) {
		return skip("Kafka refuses its message for its size")
	}
	if err != nil {
		return err
	}
	r.replayed++
	r.log.Info("replayed", attributes...)
	return nil
}
