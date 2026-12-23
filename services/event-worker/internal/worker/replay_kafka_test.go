//go:build integration && events

package worker

import (
	"context"
	"log/slog"
	"net"
	"os/exec"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/AmarnathCKR/continuity-os/services/event-worker/internal/config"
	"github.com/AmarnathCKR/continuity-os/services/internal/platform/testkafka"
	"github.com/AmarnathCKR/continuity-os/services/internal/platform/testkit"
	"github.com/twmb/franz-go/pkg/kerr"
	"github.com/twmb/franz-go/pkg/kgo"
	"github.com/twmb/franz-go/pkg/kmsg"
)

// replay runs the real program with only the settings it may have, and returns its output.
func (k kafka) replay(args ...string) string {
	k.t.Helper()
	path, err := buildWorker()
	if err != nil {
		k.t.Fatal(err)
	}
	cmd := exec.Command(path, append([]string{"dlq-replay"}, args...)...)
	lookup := k.settings("")
	for _, name := range config.ReplayKeys() {
		value, _ := lookup(name)
		cmd.Env = append(cmd.Env, name+"="+value)
	}
	output, err := cmd.CombinedOutput()
	if err != nil {
		k.t.Fatalf("%v\n%s", err, output)
	}
	return string(output)
}

// records reads a topic from its start.
func (k kafka) records(topic string) []*kgo.Record {
	k.t.Helper()
	other := k
	other.dead = topic
	return other.letters()
}

// A dead letter is replayed once its cause is gone, and counts once however often that is done. One that fails again
// becomes a new dead letter after the range.
func TestKafkaReplayCountsAnEventOnce(t *testing.T) {
	db, _ := setUp(t)
	k := newKafka(t)
	a := newTenant(t, db)
	bad := a.event(t, "c")
	original := k.message(bad)
	k.produce(k.message(a.event(t, "c")), original)
	key := original.Key
	k.produce(&kgo.Record{Topic: k.events, Key: key, Value: []byte("private-junk")})
	remove := fault(t, db, bad, raise("23514"))
	r := start(t, Options{Lookup: k.settings(db.WorkerURL, "WORKER_MAX_ATTEMPTS", "1"), Open: open(nil)})
	eventually(t, "two dead letters", func() bool { n, _ := gauge(r, t, "continuity_dead_letter_events"); return n == 2 && caughtUp(r, t) })
	remove()

	if output := k.replay("--from=0", "--to=1", "--dry-run=1"); strings.Count(output, `"would replay"`) != 2 || !strings.Contains(output, bad.RecordID) ||
		strings.Contains(output, "private") {
		t.Errorf("dry run: %s", output)
	}
	if got := len(k.records(k.events)); got != 3 {
		t.Fatalf("the dry run left %d messages on the topic", got)
	}
	for n := range 2 {
		output := k.replay("--from=0", "--to=1", "--reason="+ReasonFailed)
		if !strings.Contains(output, `"replayed":1,"skipped":0,"other_reasons":1`) {
			t.Errorf("replay %d: %s", n+1, output)
		}
		eventually(t, "the event to be counted", func() bool { return a.count(t, "c") == 2 && caughtUp(r, t) })
	}
	if a.processed(t) != 2 || len(k.letters()) != 2 {
		t.Errorf("%d processed, %d dead letters", a.processed(t), len(k.letters()))
	}
	// The end is far beyond the topic's. What fails again must not be read in the same run.
	for n := range 2 {
		if output := k.replay("--from=1", "--to="+strconv.Itoa(1+100*n)); !strings.Contains(output, `"complete":true`) {
			t.Errorf("replay of junk %d: %s", n+1, output)
		}
		wanted := 3 + 2*n
		eventually(t, "the junk to fail again", func() bool { got, _ := gauge(r, t, "continuity_dead_letter_events"); return got == int64(wanted) })
	}
	messages := k.records(k.events)
	same := slices.DeleteFunc(slices.Clone(messages), func(m *kgo.Record) bool { return string(m.Value) != string(original.Value) })
	if len(messages) != 8 || len(same) != 3 {
		t.Fatalf("%d messages, %d of them the event", len(messages), len(same))
	}
	for _, m := range same {
		if string(m.Key) != string(key) || m.Partition != same[0].Partition {
			t.Errorf("key %s on partition %d", m.Key, m.Partition)
		}
	}
	if header(same[2], "content-type") != contentType {
		t.Errorf("headers %v", same[2].Headers)
	}
	if a.count(t, "c") != 2 {
		t.Errorf("summaries %v", a.summaries(t))
	}
}

// Times are those at which Kafka stored the dead letters. A range that holds none is not an error.
func TestKafkaReplayTakesARangeOfTimes(t *testing.T) {
	k := newKafka(t)
	for _, text := range []string{"a", "b", "c"} {
		l := deadLetterOf(0, ReasonInvalid, []byte(text))
		l.Topic = k.dead
		k.produce(changed(l, headerTopic, k.events))
		time.Sleep(20 * time.Millisecond)
	}
	letters := k.letters()
	at := func(n int) string { return letters[n].Timestamp.UTC().Format(time.RFC3339Nano) }
	k.replay("--since="+at(1), "--until="+at(2))
	if got := k.records(k.events); len(got) != 1 || string(got[0].Value) != "b" {
		t.Fatalf("%d messages", len(got))
	}
	after := letters[2].Timestamp.Add(time.Hour)
	for _, args := range [][]string{
		{"--since=" + after.Format(time.RFC3339), "--until=" + after.Add(time.Hour).Format(time.RFC3339)}, {"--from=3", "--to=9"},
	} {
		if output := k.replay(args...); !strings.Contains(output, "there are no dead letters in the range") {
			t.Errorf("%v: %s", args, output)
		}
	}
	// To a time that is still to come.
	k.replay("--since="+at(2), "--until="+after.Format(time.RFC3339))
	if got := k.records(k.events); len(got) != 2 {
		t.Errorf("%d messages", len(got))
	}
}

// Kafka goes away in the middle. The error says where to go on, and going on there loses nothing.
func TestKafkaReplaySaysWhereToGoOn(t *testing.T) {
	k := newKafka(t)
	const sent = 5
	k.fill(sent)
	n := &network{}
	logs := &watched{after: 2, then: func() { n.cut(true) }}
	err := Replay(context.Background(), Selection{To: sent - 1}, ReplayOptions{Lookup: k.replaySettings, Output: logs, Kafka: KafkaOptions{Dial: n.dial}})
	if err == nil || !strings.Contains(err.Error(), "FROM=2 TO=4") || strings.Contains(err.Error(), testkafka.Address()) {
		t.Fatalf("got %v\n%s", err, logs)
	}
	k.replay("--from=2", "--to=4")
	// The message that was being sent may have arrived as well.
	if got := len(k.records(k.events)); got != sent && got != sent+1 {
		t.Errorf("%d messages, want %d", got, sent)
	}
}

// Ctrl-C stops after the message in progress.
func TestKafkaReplayStopsWhenItIsInterrupted(t *testing.T) {
	k := newKafka(t)
	k.fill(5)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	logs := &watched{after: 2, then: cancel}
	err := Replay(ctx, Selection{To: 100, Reason: ReasonInvalid}, ReplayOptions{Lookup: k.replaySettings, Output: logs})
	if err == nil || err.Error() != "stopped. To go on, run: make dlq-replay FROM=2 TO=4 REASON=INVALID_MESSAGE" {
		t.Errorf("got %v", err)
	}
	if got := len(k.records(k.events)); got != 2 {
		t.Errorf("%d messages, want 2", got)
	}
}

// Not every offset of a range is a dead letter that can be read: retention deletes some, a transaction leaves markers,
// and a small batch can expand to any size.
func TestKafkaReplayPassesWhatIsNotADeadLetter(t *testing.T) {
	k := newKafka(t)
	ctx, cancel := context.WithTimeout(context.Background(), testkit.WaitLimit)
	defer cancel()
	k.fill(3)
	large, err := kgo.NewClient(kgo.SeedBrokers(testkafka.Address()), kgo.ProducerBatchMaxBytes(20<<20), kgo.ProducerLinger(50*time.Millisecond))
	if err != nil {
		t.Fatal(err)
	}
	defer large.Close()
	zeros := func() *kgo.Record { return &kgo.Record{Topic: k.dead, Value: make([]byte, 3<<20)} }
	if err := large.ProduceSync(ctx, zeros(), zeros()).FirstErr(); err != nil {
		t.Fatal(err)
	}
	k.fill(1)
	transaction, err := kgo.NewClient(kgo.SeedBrokers(testkafka.Address()), kgo.TransactionalID(k.group))
	if err != nil {
		t.Fatal(err)
	}
	defer transaction.Close()
	if err := transaction.BeginTransaction(); err != nil {
		t.Fatal(err)
	}
	if err := transaction.ProduceSync(ctx, k.letter()).FirstErr(); err != nil {
		t.Fatal(err)
	}
	if err := transaction.EndTransaction(ctx, kgo.TryCommit); err != nil {
		t.Fatal(err)
	}
	deletion, partition := kmsg.NewDeleteRecordsRequest(), kmsg.NewDeleteRecordsRequestTopicPartition()
	partition.Offset = 1
	topic := kmsg.NewDeleteRecordsRequestTopic()
	topic.Topic, topic.Partitions = k.dead, append(topic.Partitions, partition)
	deletion.Topics, deletion.TimeoutMillis = append(deletion.Topics, topic), 5000
	response, err := deletion.RequestWith(ctx, k.client)
	if err == nil {
		err = kerr.ErrorForCode(response.Topics[0].Partitions[0].ErrorCode)
	}
	if err != nil {
		t.Fatal(err)
	}

	// Offset 0 is deleted, 3 and 4 are the large batch, and 7 is the marker.
	output := k.replay("--from=0", "--to=100")
	for _, want := range []string{`"first_offset":1`, `"from":1,"to":7`, `"from":3,"to":4`, `"complete":true,"dry_run":false,"replayed":4,"skipped":2`} {
		if !strings.Contains(output, want) {
			t.Errorf("the log lacks %s\n%s", want, output)
		}
	}
	if got := len(k.records(k.events)); got != 4 {
		t.Errorf("%d messages, want 4", got)
	}
	// If retention gets there during a run, that is an error, not a silent gap.
	cfg, err := config.LoadReplay(k.replaySettings)
	if err != nil {
		t.Fatal(err)
	}
	r := &replay{selection: Selection{DryRun: true}, eventsTopic: k.events, log: slog.New(slog.DiscardHandler)}
	if next, err := readRange(ctx, cfg, (&net.Dialer{}).DialContext, 0, 3, r); err == nil || next != 0 || r.replayed != 0 {
		t.Errorf("a deleted dead letter was passed over: next %d, %d replayed, %v", next, r.replayed, err)
	}
}

// letter is a dead letter of this test's event topic.
func (k kafka) letter() *kgo.Record {
	l := changed(deadLetterOf(0, ReasonInvalid, []byte("x")), headerTopic, k.events)
	l.Topic = k.dead
	return l
}

func (k kafka) fill(letters int) {
	k.t.Helper()
	for range letters {
		k.produce(k.letter())
	}
}

// replaySettings are the test's, without the database URL that the replay refuses.
func (k kafka) replaySettings(name string) (string, bool) {
	if !slices.Contains(config.ReplayKeys(), name) {
		return "", false
	}
	return k.settings("")(name)
}

// watched is a log that does something once it has seen some messages replayed.
type watched struct {
	testkit.Buffer
	after int
	then  func()
}

func (c *watched) Write(p []byte) (int, error) {
	if strings.Contains(string(p), `"msg":"replayed"`) {
		if c.after--; c.after == 0 {
			c.then()
		}
	}
	return c.Buffer.Write(p)
}
