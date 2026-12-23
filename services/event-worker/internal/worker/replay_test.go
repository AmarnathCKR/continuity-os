package worker

import (
	"context"
	"errors"
	"fmt"
	"math"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/AmarnathCKR/continuity-os/services/event-worker/internal/config"
	"github.com/AmarnathCKR/continuity-os/services/internal/platform/logging"
	"github.com/AmarnathCKR/continuity-os/services/internal/platform/testkit"
	"github.com/twmb/franz-go/pkg/kerr"
	"github.com/twmb/franz-go/pkg/kgo"
)

func TestTheRangeMustBeExplicit(t *testing.T) {
	since, until := time.Date(2026, 12, 23, 9, 0, 0, 0, time.UTC), time.Date(2026, 12, 23, 10, 0, 0, 0, time.UTC)
	for args, want := range map[string]Selection{
		"--from=0 --to=9":                     {From: 0, To: 9},
		"--from=3 --to=3 --reason=CRASH_LOOP": {From: 3, To: 3, Reason: ReasonCrashLoop},
		"--from=0 --to=9 --dry-run=1":         {To: 9, DryRun: true},
		// The offset after the last one must exist too.
		"--from=0 --to=9223372036854775807":                         {To: math.MaxInt64 - 1},
		"--from=0 --to=9 --dry-run=0":                               {To: 9},
		"--since=2026-12-23T09:00:00Z --until=2026-12-23T10:00:00Z": {Since: since, Until: until},
	} {
		if got, err := ParseSelection(strings.Fields(args)); err != nil || got != want {
			t.Errorf("%s: got %+v, %v", args, got, err)
		}
	}
	for args, want := range map[string]string{
		"": "give the range", "--from=0": "give the range", "--to=9": "give the range", "--reason=CRASH_LOOP": "give the range",
		"--from=0 --to=9 --since=2026-12-23T09:00:00Z": "give the range", "--from=0 --to=9 extra": "give the range",
		"--from=x --to=9": "give the range", "--from=5 --to=2": "must not be before", "--from=-1 --to=2": "0 or more",
		"--from=0 --to=9 --reason=OTHER": ReasonFailed,
		// It must not be taken for a real run.
		"--from=0 --to=9 --dry-run=maybe":                               "give the range",
		"--since=2026-12-23T09:00:00Z":                                  "give the range",
		"--since=0001-01-01T00:00:00Z --until=2026-12-23T10:00:00Z":     "before 1970",
		"--since=1969-12-31T23:59:59.999Z --until=2026-12-23T10:00:00Z": "before 1970",
		"--since=yesterday --until=today":                               "must be times",
		"--since=2026-12-23T10:00:00Z --until=2026-12-23T10:00:00Z":     "the earlier one",
	} {
		if got, err := ParseSelection(strings.Fields(args)); err == nil || !strings.Contains(err.Error(), want) {
			t.Errorf("%q: got %+v, %v", args, got, err)
		}
	}
}

// An operator pastes it. Without the options it would send what they left out, or turn a dry run into a real one.
func TestTheCommandToGoOnKeepsTheOptions(t *testing.T) {
	for want, s := range map[string]Selection{
		"To go on, run: make dlq-replay FROM=2 TO=4":                             {},
		"To go on, run: make dlq-replay FROM=2 TO=4 REASON=CRASH_LOOP DRY_RUN=1": {Reason: ReasonCrashLoop, DryRun: true},
	} {
		if got := s.goingOn(2, 4); got != want {
			t.Errorf("got %q, want %q", got, want)
		}
	}
}

func TestTheRangeStaysWithinWhatKafkaHas(t *testing.T) {
	for _, c := range [][6]int64{{0, 10, 0, 5, 0, 5}, {0, 3, 2, 5, 2, 3}, {7, 9, 0, 5, 7, 5}, {1, 2, 0, 5, 1, 2}} {
		if first, end := bounds(c[0], c[1], c[2], c[3]); first != c[4] || end != c[5] {
			t.Errorf("%v: got %d to %d", c, first, end)
		}
	}
	exact := time.Date(2026, 12, 23, 9, 0, 0, 5_000_000, time.UTC)
	if milliseconds(exact) != exact.UnixMilli() || milliseconds(exact.Add(1)) != exact.UnixMilli()+1 {
		t.Error("a time between two milliseconds must be rounded up")
	}
}

// deadLetterOf is what the worker writes for a message.
func deadLetterOf(offset int64, reason string, value []byte) *kgo.Record {
	w := &worker{cfg: config.Config{EventsTopic: "events", ConsumerGroup: "g"}}
	record := &kgo.Record{Offset: offset, Key: []byte("private-key"), Value: value}
	for _, h := range w.deadLetterHeaders(Message{Partition: 1, Offset: 9}, &permanentError{Reason: reason, Text: "text"}, 1, time.Now()) {
		record.Headers = append(record.Headers, kgo.RecordHeader{Key: h.Key, Value: []byte(h.Value)})
	}
	return record
}

func changed(record *kgo.Record, header, value string) *kgo.Record {
	record.Headers = slices.DeleteFunc(record.Headers, func(h kgo.RecordHeader) bool { return h.Key == header })
	if value != "" {
		record.Headers = append(record.Headers, kgo.RecordHeader{Key: header, Value: []byte(value)})
	}
	return record
}

func TestOnlyWhatTheWorkerGaveUpIsReplayed(t *testing.T) {
	event := encode(sample().attributes())
	letters := []*kgo.Record{
		deadLetterOf(0, ReasonFailed, event),
		deadLetterOf(1, ReasonInvalid, []byte("private-junk")),
		deadLetterOf(2, ReasonFailed, event),
		// Any local process can write these.
		changed(deadLetterOf(3, ReasonFailed, event), headerReason, ""),
		changed(deadLetterOf(4, ReasonFailed, event), headerReason, "private-reason"),
		changed(deadLetterOf(5, ReasonFailed, event), headerTopic, "private-topic"),
		// The worker left out what Kafka refused.
		changed(&kgo.Record{Offset: 6, Headers: deadLetterOf(6, ReasonInvalid, nil).Headers}, headerOmitted, "8"),
	}
	for _, c := range []struct {
		name                            string
		selection                       Selection
		sent                            []string
		replayed, skipped, otherReasons int
	}{
		{"everything", Selection{}, []string{string(event), "private-junk", string(event)}, 3, 4, 0},
		{"one reason", Selection{Reason: ReasonFailed}, []string{string(event), string(event)}, 2, 3, 2},
		{"a dry run", Selection{DryRun: true}, nil, 3, 4, 0},
	} {
		var sent []string
		logs := &testkit.Buffer{}
		r := &replay{selection: c.selection, eventsTopic: "events", log: logging.New("t", "t", "t", "info", logs),
			send: func(_ context.Context, record *kgo.Record) error {
				if string(record.Key) != "private-key" || len(record.Headers) != 1 || string(record.Headers[0].Value) != contentType {
					t.Errorf("%s: sent %+v", c.name, record)
				}
				sent = append(sent, string(record.Value))
				return nil
			}}
		for _, l := range letters {
			if err := r.letter(context.Background(), l); err != nil {
				t.Fatal(err)
			}
		}
		if !slices.Equal(sent, c.sent) || r.replayed != c.replayed || r.skipped != c.skipped || r.otherReasons != c.otherReasons {
			t.Errorf("%s: sent %d, replayed %d, skipped %d, other reasons %d", c.name, len(sent), r.replayed, r.skipped, r.otherReasons)
		}
		text := logs.String()
		if strings.Contains(text, "private") || !strings.Contains(text, sample().RecordID) || !strings.Contains(text, `"offset":0`) {
			t.Errorf("%s: logs %s", c.name, text)
		}
		if c.selection.DryRun == strings.Contains(text, `"replayed"`) {
			t.Errorf("%s: the log does not tell a dry run from a real one: %s", c.name, text)
		}
	}
}

// A message that Kafka refuses for its size holds up nothing. Any other failure ends the run, so that no dead letter is
// passed over.
func TestAFailureToSendEndsTheReplay(t *testing.T) {
	for _, c := range []struct {
		failure error
		ends    bool
	}{{kerr.MessageTooLarge, false}, {kerr.NotEnoughReplicas, true}} {
		r := &replay{eventsTopic: "events", log: logging.New("t", "t", "t", "silent", &testkit.Buffer{}),
			send: func(context.Context, *kgo.Record) error { return fmt.Errorf("sending: %w", c.failure) }}
		err := r.letter(context.Background(), deadLetterOf(0, ReasonFailed, []byte("x")))
		if errors.Is(err, c.failure) != c.ends || r.replayed != 0 {
			t.Errorf("%v: got %v, %d replayed", c.failure, err, r.replayed)
		}
	}
}

func TestTheReplayNeverLeavesThisMachine(t *testing.T) {
	env := map[string]string{"APP_ENV": "test", "APP_VERSION": "test", "KAFKA_BROKERS": "127.0.0.1:1", "KAFKA_CLIENT_ID": "test",
		"KAFKA_TOPIC_EVENTS": "a", "KAFKA_TOPIC_DEAD_LETTER": "b", "KAFKA_ACKS": "all", "KAFKA_AUTO_CREATE_TOPICS": "false"}
	lookup := func(name string) (string, bool) { v, ok := env[name]; return v, ok }
	ctx, cancel := context.WithTimeout(context.Background(), 300*time.Millisecond)
	defer cancel()
	if err := Replay(ctx, Selection{To: 9}, ReplayOptions{Lookup: lookup, Output: &testkit.Buffer{}}); err == nil || !strings.Contains(err.Error(), "make events-up") {
		t.Errorf("a broker that is down: got %v", err)
	}
	env["KAFKA_BROKERS"] = "192.0.2.1:9092"
	if err := Replay(ctx, Selection{To: 9}, ReplayOptions{Lookup: lookup, Output: &testkit.Buffer{}}); err == nil || !strings.Contains(err.Error(), "KAFKA_BROKERS") {
		t.Errorf("a remote broker: got %v", err)
	}
}
