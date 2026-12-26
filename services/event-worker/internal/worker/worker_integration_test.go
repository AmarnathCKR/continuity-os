//go:build integration

package worker

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/AmarnathCKR/continuity-os/services/event-worker/internal/config"
	"github.com/AmarnathCKR/continuity-os/services/internal/platform/postgres"
	"github.com/AmarnathCKR/continuity-os/services/internal/platform/testdb"
	"github.com/AmarnathCKR/continuity-os/services/internal/platform/testkit"
	"github.com/twmb/franz-go/pkg/kerr"
	sdkmetric "go.opentelemetry.io/otel/sdk/metric"
	"go.opentelemetry.io/otel/sdk/metric/metricdata"
)

// These tests change grants, policies and triggers of the whole database, so they do not run in parallel, and
// `make test-integration` gives this package a database of its own.

var (
	eventually = testkit.Eventually
	fast       = Intervals{Backlog: 10 * time.Millisecond, FirstBackoff: 5 * time.Millisecond, LongestBackoff: 20 * time.Millisecond}
)

const (
	group  = "test-group"
	events = "test-events"
	dead   = "test-dead"
)

// topic is Kafka in memory: one topic, one group's offsets and the dead letters. It outlives the worker's streams, so
// a worker that comes back reads on from the committed offsets.
type topic struct {
	mu         sync.Mutex
	partitions map[int32][]Message
	// The first offset of each partition, as after retention deleted older messages.
	base      map[int32]int64
	committed map[int32]int64
	dead      []letter
	opened    int
	// Decide what becomes of a call. Nil lets it succeed.
	onCommit func(Message) error
	onDead   func(value []byte) error
}

type letter struct {
	key, value string
	headers    map[string]string
}

func newMemoryTopic() *topic {
	return &topic{partitions: map[int32][]Message{}, base: map[int32]int64{}, committed: map[int32]int64{}}
}

// send adds a message and returns its offset.
func (k *topic) send(partition int32, key string, value []byte) int64 {
	k.mu.Lock()
	defer k.mu.Unlock()
	offset := k.base[partition] + int64(len(k.partitions[partition]))
	k.partitions[partition] = append(k.partitions[partition],
		Message{Partition: partition, Offset: offset, Key: []byte(key), Value: value})
	return offset
}

func (k *topic) publish(partition int32, e stored) int64 {
	return k.send(partition, e.TenantID+":"+e.CorrelationID, encode(e.attributes()))
}

func (k *topic) open(context.Context, config.Config) (Stream, error) {
	k.mu.Lock()
	defer k.mu.Unlock()
	k.opened++
	return &membership{topic: k, next: map[int32]int64{}}, nil
}

func (k *topic) set(change func()) { k.mu.Lock(); defer k.mu.Unlock(); change() }

func (k *topic) letters() []letter { k.mu.Lock(); defer k.mu.Unlock(); return slices.Clone(k.dead) }

func (k *topic) offset(partition int32) int64 {
	k.mu.Lock()
	defer k.mu.Unlock()
	return k.committed[partition]
}

// done tells whether every message is committed.
func (k *topic) done() bool {
	k.mu.Lock()
	defer k.mu.Unlock()
	for partition, messages := range k.partitions {
		if k.committed[partition] != k.base[partition]+int64(len(messages)) {
			return false
		}
	}
	return true
}

type membership struct {
	*topic
	next map[int32]int64
}

func (s *membership) Poll(ctx context.Context) ([]Message, error) {
	for ctx.Err() == nil {
		s.mu.Lock()
		var messages []Message
		for _, partition := range slices.Sorted(maps.Keys(s.partitions)) {
			at, started := s.next[partition]
			if !started {
				at = max(s.committed[partition], s.base[partition])
			}
			for _, m := range s.partitions[partition][at-s.base[partition]:] {
				m.First, started = !started, true
				messages = append(messages, m)
				s.next[partition] = m.Offset + 1
			}
		}
		s.mu.Unlock()
		if len(messages) > 0 {
			return messages, nil
		}
		time.Sleep(2 * time.Millisecond)
	}
	return nil, ctx.Err()
}

func (s *membership) Commit(_ context.Context, m Message) error {
	s.mu.Lock()
	judge := s.onCommit
	s.mu.Unlock()
	if judge != nil {
		if err := judge(m); err != nil {
			return err
		}
	}
	s.set(func() { s.committed[m.Partition] = m.Offset + 1 })
	return nil
}

func (s *membership) DeadLetter(_ context.Context, key, value []byte, headers []Header) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.onDead != nil {
		if err := s.onDead(value); err != nil {
			return err
		}
	}
	l := letter{key: string(key), value: string(value), headers: map[string]string{}}
	for _, h := range headers {
		l.headers[h.Key] = h.Value
	}
	s.dead = append(s.dead, l)
	return nil
}

func (s *membership) Backlog(context.Context) (Backlog, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	b := Backlog{Lag: map[int32]int64{}, DeadLetters: int64(len(s.dead))}
	for partition, messages := range s.partitions {
		b.Lag[partition] = s.base[partition] + int64(len(messages)) - max(s.committed[partition], s.base[partition])
	}
	return b, nil
}

func (s *membership) Close() {}

func workerSettings(databaseURL string, overrides ...string) func(string) (string, bool) {
	env := map[string]string{
		"APP_ENV": "test", "APP_VERSION": "test", "LOG_LEVEL": "debug", "WORKER_DATABASE_URL": databaseURL,
		"WORKER_MAX_ATTEMPTS": "5", "KAFKA_BROKERS": "127.0.0.1:9092", "KAFKA_CLIENT_ID": "test", "KAFKA_CONSUMER_GROUP": group,
		"KAFKA_TOPIC_EVENTS": events, "KAFKA_TOPIC_DEAD_LETTER": dead, "KAFKA_ACKS": "all", "KAFKA_AUTO_CREATE_TOPICS": "false",
	}
	for i := 0; i+1 < len(overrides); i += 2 {
		env[overrides[i]] = overrides[i+1]
	}
	return func(name string) (string, bool) { v, ok := env[name]; return v, ok }
}

type running struct {
	logs   *testkit.Buffer
	reader *sdkmetric.ManualReader
	// Closed when the worker has ended, also by a crash.
	ended chan struct{}
	// Why Run returned. Nil after a crash as well.
	err    error
	cancel context.CancelFunc
}

// start runs a worker until the test ends, or until stop.
func start(t *testing.T, o Options) *running {
	t.Helper()
	r := &running{logs: &testkit.Buffer{}, reader: sdkmetric.NewManualReader(), ended: make(chan struct{})}
	var ctx context.Context
	ctx, r.cancel = context.WithCancel(context.Background())
	o.Output, o.MeterProvider = r.logs, sdkmetric.NewMeterProvider(sdkmetric.WithReader(r.reader))
	if o.Intervals == nil {
		o.Intervals = &fast
	}
	go func() {
		defer close(r.ended)
		r.err = Run(ctx, o)
	}()
	t.Cleanup(func() {
		if err := r.stop(t); err != nil {
			t.Errorf("the worker ended with %v", err)
		}
		if t.Failed() {
			t.Logf("logs of %s\n%s", t.Name(), r.logs)
		}
	})
	return r
}

func (r *running) stop(t *testing.T) error {
	t.Helper()
	r.cancel()
	return r.wait(t)
}

func (r *running) wait(t *testing.T) error {
	t.Helper()
	select {
	case <-r.ended:
		return r.err
	case <-time.After(testkit.WaitLimit):
		t.Fatalf("the worker did not end\n%s", r.logs)
		return nil
	}
}

// crash ends the worker's goroutine at once, as a crash of the process would: nothing after it runs, except that the
// database session and the stream close, which the operating system would do.
func crash() { runtime.Goexit() }

type measured struct {
	gauges map[string]int64
	lags   metricdata.HistogramDataPoint[float64]
}

func (r *running) metrics(t *testing.T) measured {
	t.Helper()
	var collected metricdata.ResourceMetrics
	if err := r.reader.Collect(context.Background(), &collected); err != nil {
		t.Fatal(err)
	}
	out := measured{gauges: map[string]int64{}}
	for _, scope := range collected.ScopeMetrics {
		for _, m := range scope.Metrics {
			switch data := m.Data.(type) {
			case metricdata.Gauge[int64]:
				for _, p := range data.DataPoints {
					name := m.Name
					if partition, ok := p.Attributes.Value("partition"); ok {
						name += " " + strconv.FormatInt(partition.AsInt64(), 10)
					}
					if stream, ok := p.Attributes.Value("stream"); ok {
						name += " " + stream.AsString()
					}
					out.gauges[name] = p.Value
				}
			case metricdata.Histogram[float64]:
				out.lags = data.DataPoints[0]
			}
		}
	}
	return out
}

type tenant struct {
	testdb.Scope
	db           testdb.DB
	credentialID string
}

func newTenant(t *testing.T, db testdb.DB) tenant {
	t.Helper()
	s := db.CreateScope(t)
	return tenant{Scope: s, db: db, credentialID: db.CreateCredential(t, s, testdb.Random(32), testdb.CredentialOptions{})}
}

const ordinary = "2026-12-22T10:00:00.000001Z"

// store adds an event as the gateway does, received ten seconds ago.
func (p tenant) store(t *testing.T, correlation, eventType, eventTime string) stored {
	t.Helper()
	var e stored
	p.db.QueryRow(t, `
INSERT INTO continuityos.event_inbox (tenant_id, project_id, system_id, environment_id, service_id, credential_id, event_id,
  source, type, event_time, received_at, clock_skew, correlation_id, causation_id, traceparent, content_hash, envelope, data)
VALUES ($1, $2, $3, $4, $5, $6, 'private-' || gen_random_uuid(), '/private-source', $7, $8::text::timestamptz,
  now() - interval '10 seconds', false, $9, 'private-cause', '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01',
  repeat('0', 64), '{"note":"secret-envelope"}', '{"note":"secret-data"}')
RETURNING id::text, tenant_id::text, project_id::text, system_id::text, environment_id::text, service_id::text, event_id,
  source, type, event_time, received_at, correlation_id, causation_id, traceparent`,
		[]any{&e.RecordID, &e.TenantID, &e.ProjectID, &e.SystemID, &e.EnvironmentID, &e.ServiceID, &e.EventID, &e.Source, &e.Type,
			&e.EventTime, &e.ReceivedAt, &e.CorrelationID, &e.CausationID, &e.Traceparent},
		p.TenantID, p.ProjectID, p.SystemID, p.EnvironmentID, p.ServiceID, p.credentialID, eventType, eventTime, correlation)
	return e
}

func (p tenant) event(t *testing.T, correlation string) stored {
	t.Helper()
	return p.store(t, correlation, "order.created", ordinary)
}

type summary struct {
	First, Last string
	Count       int
	RecordID    string
	Type        string
}

// summaries are an organization's, by correlation ID.
func (p tenant) summaries(t *testing.T) map[string]summary {
	t.Helper()
	var raw []byte
	p.db.QueryRow(t, `
SELECT coalesce(json_object_agg(correlation_id, json_build_object(
  'First', to_char(first_event_time AT TIME ZONE 'UTC', 'HH24:MI:SS.US'), 'Last', to_char(last_event_time AT TIME ZONE 'UTC', 'HH24:MI:SS.US'),
  'Count', event_count, 'RecordID', latest_record_id, 'Type', latest_type)), '{}')
FROM continuityos.correlation_summaries WHERE tenant_id = $1`, []any{&raw}, p.TenantID)
	out := map[string]summary{}
	if err := json.Unmarshal(raw, &out); err != nil {
		t.Fatal(err)
	}
	return out
}

func (p tenant) processed(t *testing.T) (count int) {
	t.Helper()
	p.db.QueryRow(t, "SELECT count(*) FROM continuityos.processed_events WHERE tenant_id = $1", []any{&count}, p.TenantID)
	return count
}

// count is how many events a correlation's summary holds.
func (p tenant) count(t *testing.T, correlation string) int {
	t.Helper()
	return p.summaries(t)[correlation].Count
}

type attemptsRow struct {
	Offset   int64
	Attempts int
}

func starts(t *testing.T, db testdb.DB, partition int32) (row attemptsRow) {
	t.Helper()
	db.QueryRow(t, `SELECT coalesce(max(committed_offset), -1), coalesce(max(attempts), -1) FROM continuityos.consumer_attempts
WHERE consumer_group = $1 AND topic = $2 AND kafka_partition = $3`, []any{&row.Offset, &row.Attempts}, group, events, partition)
	return row
}

func setUp(t *testing.T) (testdb.DB, *topic) {
	t.Helper()
	db := testdb.Get(t)
	db.Exec(t, "DELETE FROM continuityos.consumer_attempts")
	return db, newMemoryTopic()
}

// fault makes recording one event run a statement first, until the returned function is called.
func fault(t *testing.T, db testdb.DB, e stored, statement string) (remove func()) {
	t.Helper()
	db.Exec(t, `CREATE OR REPLACE FUNCTION public.test_fault() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN IF NEW.record_id = TG_ARGV[0]::uuid THEN `+statement+`; END IF; RETURN NEW; END $$`)
	db.Exec(t, "CREATE TRIGGER test_fault BEFORE INSERT ON continuityos.processed_events FOR EACH ROW EXECUTE FUNCTION public.test_fault('"+e.RecordID+"')")
	remove = sync.OnceFunc(func() { db.Exec(t, "DROP TRIGGER test_fault ON continuityos.processed_events") })
	t.Cleanup(remove)
	return remove
}

func raise(code string) string {
	return "RAISE EXCEPTION 'secret-detail' USING ERRCODE = '" + code + "'"
}

// permutations of 0 to n-1.
func permutations(n int) [][]int {
	if n == 0 {
		return [][]int{{}}
	}
	var all [][]int
	for _, shorter := range permutations(n - 1) {
		for i := range n {
			all = append(all, slices.Insert(slices.Clone(shorter), i, n-1))
		}
	}
	return all
}

// The summary is the same whatever order the events arrive in, also when two are at the same time.
func TestEveryOrderGivesTheSameSummary(t *testing.T) {
	db, k := setUp(t)
	a := newTenant(t, db)
	shapes := []struct{ eventType, eventTime string }{
		{"order.paid", "2026-12-22T10:00:02.000002Z"}, {"order.created", "2026-12-22T10:00:01.000001Z"},
		{"order.shipped", "2026-12-22T10:00:02.000002Z"}, {"order.checked", "2026-12-22T10:00:01.500000Z"},
	}
	want := map[string]summary{}
	for i, order := range permutations(len(shapes)) {
		correlation := fmt.Sprintf("c-%d", i)
		var stories []stored
		for _, s := range shapes {
			stories = append(stories, a.store(t, correlation, s.eventType, s.eventTime))
		}
		latest := stories[0]
		if stories[2].RecordID > latest.RecordID {
			latest = stories[2]
		}
		want[correlation] = summary{"10:00:01.000001", "10:00:02.000002", len(shapes), latest.RecordID, latest.Type}
		for _, n := range order {
			k.publish(int32(i%3), stories[n])
		}
	}
	start(t, Options{Lookup: workerSettings(db.WorkerURL), Open: k.open})
	eventually(t, "every message", k.done)
	if got := a.summaries(t); !maps.Equal(got, want) {
		t.Fatalf("got  %v\nwant %v", got, want)
	}
	if len(k.letters()) != 0 {
		t.Errorf("dead letters %v", k.letters())
	}
}

// Repeats on the stream, a lost offset, and another consumer group change nothing.
func TestAnEventCountsOnceHoweverOftenItArrives(t *testing.T) {
	db, k := setUp(t)
	a, b := newTenant(t, db), newTenant(t, db)
	// The same correlation ID in two organizations is two correlations.
	x, y, other := a.event(t, "c"), a.event(t, "c"), b.event(t, "c")
	for _, e := range []stored{x, x, y, other, x, y} {
		k.publish(0, e)
	}
	r := start(t, Options{Lookup: workerSettings(db.WorkerURL), Open: k.open})
	eventually(t, "every message", k.done)
	if err := r.stop(t); err != nil {
		t.Fatal(err)
	}
	want := a.summaries(t)
	if want["c"].Count != 2 || b.count(t, "c") != 1 {
		t.Fatalf("summaries %v and %v", want, b.summaries(t))
	}
	for _, name := range []string{group, "another-group"} {
		k.set(func() { k.committed = map[int32]int64{} })
		r := start(t, Options{Lookup: workerSettings(db.WorkerURL, "KAFKA_CONSUMER_GROUP", name), Open: k.open})
		eventually(t, "every message again", k.done)
		if err := r.stop(t); err != nil {
			t.Fatal(err)
		}
		if got := a.summaries(t); !maps.Equal(got, want) || b.count(t, "c") != 1 {
			t.Errorf("%s: got %v, want %v", name, got, want)
		}
	}
	if a.processed(t) != 2 || len(k.letters()) != 0 {
		t.Errorf("%d processed, dead letters %v", a.processed(t), k.letters())
	}
}

// The offset moves only after the transaction, one message at a time. A crash or a failure in between repeats the
// message, and it counts once.
func TestAStopBetweenTheTransactionAndTheOffsetRepeatsTheMessage(t *testing.T) {
	db, k := setUp(t)
	a := newTenant(t, db)
	for range 3 {
		k.publish(0, a.event(t, "c"))
	}
	var commits []int64
	crashed, lost := false, false
	k.onCommit = func(m Message) error {
		commits = append(commits, m.Offset)
		if got := a.count(t, "c"); got != int(m.Offset)+1 {
			t.Errorf("offset %d is being committed with %d events counted", m.Offset, got)
		}
		switch {
		case m.Offset == 1 && !crashed:
			crashed = true
			crash()
		case m.Offset == 2 && !lost:
			lost = true
			return kerr.IllegalGeneration
		}
		return nil
	}
	first := start(t, Options{Lookup: workerSettings(db.WorkerURL), Open: k.open})
	_ = first.wait(t)
	if k.offset(0) != 1 || a.count(t, "c") != 2 {
		t.Fatalf("offset %d, %d events", k.offset(0), a.count(t, "c"))
	}
	second := start(t, Options{Lookup: workerSettings(db.WorkerURL), Open: k.open})
	eventually(t, "every message", k.done)
	if err := second.stop(t); err != nil {
		t.Fatal(err)
	}
	if want := []int64{0, 1, 1, 2, 2}; !slices.Equal(commits, want) {
		t.Errorf("commits %v, want %v", commits, want)
	}
	if a.count(t, "c") != 3 || k.opened != 3 || len(k.letters()) != 0 {
		t.Errorf("%d events, %d streams, dead letters %v", a.count(t, "c"), k.opened, k.letters())
	}
	if !strings.Contains(second.logs.String(), "ILLEGAL_GENERATION") {
		t.Error("the log does not give Kafka's reason")
	}
}

// Messages that any local process could write change nothing, and do not hold up the good ones around them.
func TestForgedMessagesAreDeadLettered(t *testing.T) {
	db, k := setUp(t)
	a, b := newTenant(t, db), newTenant(t, db)
	victim, theirs := a.event(t, "victim"), b.event(t, "theirs")
	change := func(e stored, name string, value any) []byte {
		attributes := e.attributes()
		attributes[name] = value
		return encode(attributes)
	}
	forged := []struct {
		reason, detail string
		value          []byte
	}{
		{ReasonInvalid, "not a message", []byte("{")},
		{ReasonInvalid, "not a message", nil},
		{ReasonUnknownRecord, "no such event", change(victim, "cosrecordid", "0197f1a0-0000-7000-8000-000000000000")},
		{ReasonUnknownRecord, "no such event", change(victim, "tenantid", "0197f1a0-0000-7000-8000-000000000000")},
		// Another organization's event, claimed by this one.
		{ReasonUnknownRecord, "no such event", change(theirs, "tenantid", a.TenantID)},
		{ReasonMismatch, "another type", change(victim, "type", "order.refunded")},
		{ReasonMismatch, "another correlationid", change(victim, "correlationid", "private-other")},
		{ReasonMismatch, "another time", change(victim, "time", "2030-01-01T00:00:00Z")},
		{ReasonMismatch, "another environmentid", change(victim, "environmentid", b.EnvironmentID)},
	}
	k.publish(0, a.event(t, "good"))
	for i, f := range forged {
		k.send(0, fmt.Sprintf("key-%d", i), f.value)
	}
	// The key names another organization. Only the value counts.
	k.send(0, b.TenantID+":good", encode(a.event(t, "good").attributes()))
	r := start(t, Options{Lookup: workerSettings(db.WorkerURL), Open: k.open})
	eventually(t, "every message", k.done)

	letters := k.letters()
	if len(letters) != len(forged) {
		t.Fatalf("%d dead letters, want %d", len(letters), len(forged))
	}
	for i, l := range letters {
		if l.key != fmt.Sprintf("key-%d", i) || l.value != string(forged[i].value) {
			t.Errorf("%d: the key or value changed: %v", i, l)
		}
		h := l.headers
		if h[headerReason] != forged[i].reason || !strings.Contains(h[headerMessage], forged[i].detail) || h[headerAttempts] != "1" ||
			h[headerTopic] != events || h[headerPartition] != "0" || h[headerOffset] != strconv.Itoa(i+1) || h[headerGroup] != group {
			t.Errorf("%d: headers %v, want %s", i, h, forged[i].reason)
		}
		if at, err := time.Parse(time.RFC3339Nano, h[headerTime]); err != nil || time.Since(at) > time.Minute {
			t.Errorf("%d: time %s", i, h[headerTime])
		}
		if len(h) != 8 || strings.Contains(fmt.Sprint(h), "private") {
			t.Errorf("%d: headers %v", i, h)
		}
	}
	if got := a.summaries(t); len(got) != 1 || got["good"].Count != 2 {
		t.Errorf("summaries %v", got)
	}
	if a.processed(t) != 2 || b.processed(t) != 0 || len(b.summaries(t)) != 0 {
		t.Errorf("processed %d and %d, summaries %v", a.processed(t), b.processed(t), b.summaries(t))
	}
	// Later, the events that were impersonated still count.
	k.publish(0, victim)
	k.publish(0, theirs)
	eventually(t, "the real messages", k.done)
	if a.count(t, "victim") != 1 || b.count(t, "theirs") != 1 {
		t.Errorf("summaries %v and %v", a.summaries(t), b.summaries(t))
	}
	if logs := r.logs.String(); strings.Contains(logs, "private") || strings.Contains(logs, "secret") {
		t.Errorf("the log holds event content\n%s", logs)
	}
}

// A message that crashes the worker on every start is found, although the worker cannot say so when it happens, and the
// good ones before it are not blamed.
func TestAMessageThatKeepsCrashingTheWorkerIsDeadLettered(t *testing.T) {
	db, k := setUp(t)
	a := newTenant(t, db)
	// Retention has deleted older messages, and the group has no committed offset yet.
	k.base[0] = 40
	for range 3 {
		k.publish(0, a.event(t, "good"))
	}
	poison := k.publish(0, a.event(t, "poison"))
	k.publish(0, a.event(t, "good"))
	crashes := 0
	run := func() *running {
		return start(t, Options{Lookup: workerSettings(db.WorkerURL), Open: k.open, before: func(m Message) {
			if m.Offset == poison {
				crashes++
				crash()
			}
		}})
	}
	// The first start is at the first good message, so it does not count against the poison one.
	for n := range 6 {
		if n > 0 {
			if got := starts(t, db, 0); got.Attempts != max(0, n-1) {
				t.Errorf("before start %d: %+v", n+1, got)
			}
		}
		_ = run().wait(t)
		if len(k.letters()) != 0 {
			t.Fatalf("a dead letter after %d crashes: %v", crashes, k.letters())
		}
	}
	if got := starts(t, db, 0); got != (attemptsRow{poison, 5}) || k.offset(0) != poison {
		t.Fatalf("%+v, committed %d, want five starts at %d", got, k.offset(0), poison)
	}
	run()
	eventually(t, "every message", k.done)
	letters := k.letters()
	if len(letters) != 1 || letters[0].headers[headerReason] != ReasonCrashLoop || letters[0].headers[headerAttempts] != "5" ||
		letters[0].headers[headerOffset] != strconv.FormatInt(poison, 10) {
		t.Fatalf("dead letters %v", letters)
	}
	if crashes != 6 || a.count(t, "good") != 4 || a.count(t, "poison") != 0 {
		t.Errorf("%d crashes, summaries %v", crashes, a.summaries(t))
	}
}

// Crashes on different messages, as when an operator kills the worker, condemn none of them. Neither do crashes after a
// message was applied, before its offset was committed.
func TestUnrelatedCrashesCondemnNoMessage(t *testing.T) {
	db, k := setUp(t)
	a := newTenant(t, db)
	// The first start position is above zero, and is recorded as it is.
	k.base[0] = 7
	for range 8 {
		k.publish(0, a.event(t, "c"))
	}
	seen := map[int64]int{}
	for offset := int64(7); offset < 15; offset++ {
		r := start(t, Options{Lookup: workerSettings(db.WorkerURL), Open: k.open, before: func(m Message) {
			if seen[m.Offset]++; seen[m.Offset] == 1 {
				crash()
			}
		}})
		_ = r.wait(t)
		if offset == 7 {
			if got := starts(t, db, 0); got != (attemptsRow{7, 1}) {
				t.Errorf("after the first start: %+v", got)
			}
		}
	}
	k.set(func() { k.onCommit = func(Message) error { crash(); return nil } })
	for range 8 {
		_ = start(t, Options{Lookup: workerSettings(db.WorkerURL), Open: k.open}).wait(t)
	}
	k.set(func() { k.onCommit = nil })
	start(t, Options{Lookup: workerSettings(db.WorkerURL), Open: k.open})
	eventually(t, "every message", k.done)
	if len(k.letters()) != 0 || a.count(t, "c") != 8 {
		t.Errorf("dead letters %v, summaries %v", k.letters(), a.summaries(t))
	}
}

// However long PostgreSQL is unavailable, no message is blamed and no offset moves.
func TestTransientDatabaseErrorsNeverCount(t *testing.T) {
	for _, code := range []string{"08006", "53300", "57P01", "57P02", "57P03"} {
		t.Run(code, func(t *testing.T) {
			db, k := setUp(t)
			a := newTenant(t, db)
			e := a.event(t, "c")
			k.publish(0, e)
			remove := fault(t, db, e, raise(code))
			// The worker also restarts more often than a message may crash it.
			for range 7 {
				r := start(t, Options{Lookup: workerSettings(db.WorkerURL), Open: k.open})
				eventually(t, "several failures", func() bool {
					return strings.Count(r.logs.String(), "the database is unavailable") >= 3
				})
				if !strings.Contains(r.logs.String(), "SQLSTATE "+code) || strings.Contains(r.logs.String(), "secret-detail") {
					t.Errorf("logs %s", r.logs)
				}
				if err := r.stop(t); err != nil {
					t.Fatal(err)
				}
			}
			r := start(t, Options{Lookup: workerSettings(db.WorkerURL), Open: k.open})
			eventually(t, "more failures than a message has attempts", func() bool {
				return strings.Count(r.logs.String(), "the database is unavailable") >= 8
			})
			if k.offset(0) != 0 || len(k.letters()) != 0 || a.processed(t) != 0 {
				t.Fatalf("offset %d, dead letters %v", k.offset(0), k.letters())
			}
			remove()
			eventually(t, "the message", k.done)
			if a.count(t, "c") != 1 || len(k.letters()) != 0 {
				t.Errorf("summaries %v, dead letters %v", a.summaries(t), k.letters())
			}
		})
	}
}

// The worker can also stop after a single transient error, before it tries again.
func TestAStopAfterATransientErrorDoesNotCount(t *testing.T) {
	db, k := setUp(t)
	a := newTenant(t, db)
	e := a.event(t, "c")
	k.publish(0, e)
	remove := fault(t, db, e, raise("53300"))
	slow := Intervals{Backlog: time.Second, FirstBackoff: time.Minute, LongestBackoff: time.Minute}
	for n := range 7 {
		r := start(t, Options{Lookup: workerSettings(db.WorkerURL), Open: k.open, Intervals: &slow})
		eventually(t, "the failure", func() bool { return strings.Contains(r.logs.String(), "the database is unavailable") })
		if err := r.stop(t); err != nil {
			t.Fatal(err)
		}
		if got := starts(t, db, 0); got != (attemptsRow{0, 0}) {
			t.Fatalf("after %d starts: %+v", n+1, got)
		}
	}
	remove()
	start(t, Options{Lookup: workerSettings(db.WorkerURL), Open: k.open})
	eventually(t, "the message", k.done)
	if a.count(t, "c") != 1 || len(k.letters()) != 0 {
		t.Errorf("summaries %v, dead letters %v", a.summaries(t), k.letters())
	}
}

// A connection that ends in the middle of a transaction is replaced, and the message is tried again.
func TestALostConnectionIsReplaced(t *testing.T) {
	db, k := setUp(t)
	a := newTenant(t, db)
	e := a.event(t, "c")
	k.publish(0, e)
	remove := fault(t, db, e, "PERFORM pg_sleep(30)")
	r := start(t, Options{Lookup: workerSettings(db.WorkerURL), Open: k.open})
	const ending = `SELECT count(pg_terminate_backend(pid)) FROM pg_stat_activity
WHERE usename = 'continuityos_worker' AND datname = current_database() AND wait_event = 'PgSleep'`
	for range 6 {
		eventually(t, "the worker to be in the transaction", func() bool {
			var ended int
			db.QueryRow(t, ending, []any{&ended})
			return ended == 1
		})
	}
	remove()
	db.Exec(t, `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename = 'continuityos_worker' AND datname = current_database()`)
	eventually(t, "the message", k.done)
	if a.count(t, "c") != 1 || len(k.letters()) != 0 {
		t.Errorf("summaries %v, dead letters %v\n%s", a.summaries(t), k.letters(), r.logs)
	}
}

// Any other database error is tried WORKER_MAX_ATTEMPTS times, and then holds up nobody.
func TestAMessageThatKeepsFailingIsDeadLettered(t *testing.T) {
	db, k := setUp(t)
	a := newTenant(t, db)
	bad := a.event(t, "bad")
	k.publish(0, bad)
	k.publish(0, a.event(t, "good"))
	fault(t, db, bad, raise("23514"))
	r := start(t, Options{Lookup: workerSettings(db.WorkerURL, "WORKER_MAX_ATTEMPTS", "3"), Open: k.open})
	eventually(t, "every message", k.done)
	letters := k.letters()
	if len(letters) != 1 || letters[0].headers[headerReason] != ReasonFailed || letters[0].headers[headerAttempts] != "3" ||
		!strings.HasSuffix(letters[0].headers[headerMessage], "SQLSTATE 23514") {
		t.Fatalf("dead letters %v", letters)
	}
	if got := strings.Count(r.logs.String(), "a message could not be processed"); got != 2 {
		t.Errorf("%d retries, want 2", got)
	}
	if got := a.summaries(t); len(got) != 1 || got["good"].Count != 1 || a.processed(t) != 1 {
		t.Errorf("summaries %v", got)
	}
	if strings.Contains(r.logs.String(), "secret-detail") || strings.Contains(fmt.Sprint(letters), "secret-detail") {
		t.Error("the database's message was repeated")
	}
}

// A panic counts as a failed attempt and does not end the worker.
func TestAPanicIsRecoveredAndCounted(t *testing.T) {
	db, k := setUp(t)
	a := newTenant(t, db)
	passing, failing := k.publish(0, a.event(t, "once")), k.publish(0, a.event(t, "always"))
	k.publish(0, a.event(t, "never"))
	tries := map[int64]int{}
	r := start(t, Options{Lookup: workerSettings(db.WorkerURL), Open: k.open, before: func(m Message) {
		tries[m.Offset]++
		if m.Offset == passing && tries[m.Offset] == 1 || m.Offset == failing {
			panic("secret-panic")
		}
	}})
	eventually(t, "every message", k.done)
	letters := k.letters()
	if len(letters) != 1 || letters[0].headers[headerReason] != ReasonFailed || letters[0].headers[headerAttempts] != "5" ||
		letters[0].headers[headerOffset] != "1" || tries[failing] != 5 {
		t.Fatalf("%d tries, dead letters %v", tries[failing], letters)
	}
	if a.count(t, "once") != 1 || a.count(t, "never") != 1 || a.count(t, "always") != 0 {
		t.Errorf("summaries %v", a.summaries(t))
	}
	if text := r.logs.String() + fmt.Sprint(letters); strings.Contains(text, "secret-panic") || !strings.Contains(text, "panic (string) at ") ||
		!strings.Contains(text, "TestAPanicIsRecoveredAndCounted") {
		t.Errorf("the panic is not named by type and place\n%s", text)
	}
}

// 42501 is a refusal by row-level security if every grant is there, and a setup mistake if not.
func TestARefusalIsTheMessagesFaultAndAMissingGrantIsNot(t *testing.T) {
	db, k := setUp(t)
	a := newTenant(t, db)
	refused := a.event(t, "refused")
	k.publish(0, refused)
	db.Exec(t, `CREATE POLICY test_refusal ON continuityos.processed_events AS RESTRICTIVE FOR INSERT TO continuityos_worker
WITH CHECK (record_id <> '`+refused.RecordID+`')`)
	t.Cleanup(func() { db.Exec(t, "DROP POLICY test_refusal ON continuityos.processed_events") })
	r := start(t, Options{Lookup: workerSettings(db.WorkerURL), Open: k.open})
	eventually(t, "the refused message", k.done)
	if letters := k.letters(); len(letters) != 1 || letters[0].headers[headerReason] != ReasonTenantRefused || letters[0].headers[headerAttempts] != "1" {
		t.Fatalf("dead letters %v", letters)
	}

	db.Exec(t, "REVOKE UPDATE ON continuityos.correlation_summaries FROM continuityos_worker")
	db.Exec(t, "REVOKE UPDATE (event_count) ON continuityos.correlation_summaries FROM continuityos_worker")
	restore := sync.OnceFunc(func() {
		db.Exec(t, `GRANT UPDATE (first_event_time, last_event_time, event_count, latest_record_id, latest_type, updated_at)
ON continuityos.correlation_summaries TO continuityos_worker`)
	})
	t.Cleanup(restore)
	last := k.publish(0, a.event(t, "good"))
	err := r.wait(t)
	r.err = nil
	var unsafe *postgres.UnsafeSessionError
	if !errors.As(err, &unsafe) || !strings.Contains(err.Error(), "UPDATE on correlation_summaries.event_count") {
		t.Fatalf("the worker ended with %v", err)
	}
	if k.offset(0) != last || len(k.letters()) != 1 {
		t.Fatalf("offset %d, dead letters %v", k.offset(0), k.letters())
	}
	restore()
	start(t, Options{Lookup: workerSettings(db.WorkerURL), Open: k.open})
	eventually(t, "the good message", k.done)
	if a.count(t, "good") != 1 || len(k.letters()) != 1 {
		t.Errorf("summaries %v, dead letters %v", a.summaries(t), k.letters())
	}
}

func TestTheWorkerDoesNotStartWithAnUnsafeSession(t *testing.T) {
	db, k := setUp(t)
	k.publish(0, newTenant(t, db).event(t, "c"))
	refuses := func(name, url, want string) {
		t.Helper()
		ctx, cancel := context.WithTimeout(context.Background(), testkit.WaitLimit)
		defer cancel()
		err := Run(ctx, Options{Lookup: workerSettings(url), Output: &testkit.Buffer{}, Open: k.open})
		if err == nil || !strings.Contains(err.Error(), want) || strings.Contains(err.Error(), "pw-not-real") {
			t.Errorf("%s: got %v, want %q", name, err, want)
		}
	}
	refuses("another role", db.RelayURL, "logged in as continuityos_relay")
	refuses("the superuser", db.AdminURL, "superuser")
	refuses("a database that is down", "postgresql://continuityos_worker:pw-not-real@127.0.0.1:1/x", "Is it running?")
	db.Exec(t, "REVOKE INSERT ON continuityos.processed_events FROM continuityos_worker")
	t.Cleanup(func() { db.Exec(t, "GRANT INSERT ON continuityos.processed_events TO continuityos_worker") })
	refuses("a missing grant", db.WorkerURL, "INSERT on processed_events.record_id")
	db.Exec(t, "GRANT INSERT ON continuityos.processed_events TO continuityos_worker")
	consumerFor := func(worker string) string {
		return `CREATE OR REPLACE FUNCTION continuityos.current_consumer() RETURNS text LANGUAGE sql STABLE
			RETURN CASE current_user WHEN 'continuityos_worker' THEN '` + worker + `'
			WHEN 'continuityos_evaluator' THEN 'contract-evaluator' END`
	}
	db.Exec(t, consumerFor("contract-evaluator"))
	t.Cleanup(func() { db.Exec(t, consumerFor("correlation-projector")) })
	refuses("a database that maps the worker to another consumer", db.WorkerURL, "write as correlation-projector")
	db.Exec(t, consumerFor("correlation-projector"))
	db.Exec(t, "ALTER TABLE continuityos.consumer_attempts RENAME TO test_renamed")
	t.Cleanup(func() { db.Exec(t, "ALTER TABLE continuityos.test_renamed RENAME TO consumer_attempts") })
	refuses("a missing table", db.WorkerURL, "make migrate")
	if k.opened != 0 {
		t.Error("the worker read the stream")
	}
}

// Until Kafka has the dead letter, the offset stays. One that Kafka refuses for its size goes without its content.
func TestADeadLetterIsNeverLost(t *testing.T) {
	db, k := setUp(t)
	k.send(0, "key", []byte("bad"))
	k.send(0, "key", []byte("large"))
	tries := 0
	k.onDead = func(value []byte) error {
		switch string(value) {
		case "bad":
			if tries++; tries < 8 {
				return kerr.UnknownTopicOrPartition
			}
		case "large":
			return kerr.MessageTooLarge
		}
		return nil
	}
	k.onCommit = func(m Message) error {
		if got := len(k.letters()); got != int(m.Offset)+1 {
			t.Errorf("offset %d is being committed with %d dead letters", m.Offset, got)
		}
		return nil
	}
	r := start(t, Options{Lookup: workerSettings(db.WorkerURL), Open: k.open})
	eventually(t, "both messages", k.done)
	letters := k.letters()
	if letters[0].value != "bad" || letters[0].headers[headerOmitted] != "" || letters[0].headers[headerAttempts] != "1" {
		t.Errorf("first %v", letters[0])
	}
	if l := letters[1]; l.key != "" || l.value != "" || l.headers[headerOmitted] != "8" || l.headers[headerReason] != ReasonInvalid ||
		l.headers[headerOffset] != "1" {
		t.Errorf("second %v", l)
	}
	if !strings.Contains(r.logs.String(), "UNKNOWN_TOPIC_OR_PARTITION") {
		t.Error("the log does not give Kafka's reason")
	}
}

// Stopping the worker lets the message in progress finish, with its offset, and starts no other.
func TestAShutdownFinishesTheMessage(t *testing.T) {
	db, k := setUp(t)
	a := newTenant(t, db)
	k.publish(0, a.event(t, "c"))
	k.publish(0, a.event(t, "c"))
	entered, release := make(chan struct{}), make(chan struct{})
	var handled atomic.Int32
	r := start(t, Options{Lookup: workerSettings(db.WorkerURL), Open: k.open, before: func(Message) {
		if handled.Add(1) == 1 {
			close(entered)
			<-release
		}
	}})
	select {
	case <-entered:
	case <-time.After(testkit.WaitLimit):
		t.Fatal("no message was handled")
	}
	r.cancel()
	select {
	case <-r.ended:
		t.Fatal("the worker stopped in the middle of a message")
	case <-time.After(100 * time.Millisecond):
	}
	close(release)
	if err := r.wait(t); err != nil {
		t.Fatal(err)
	}
	if a.count(t, "c") != 1 || k.offset(0) != 1 || handled.Load() != 1 {
		t.Errorf("%d events, offset %d, %d handled", a.count(t, "c"), k.offset(0), handled.Load())
	}
}

func TestTheMetricsShowTheLag(t *testing.T) {
	db, k := setUp(t)
	a := newTenant(t, db)
	stuck := a.event(t, "c")
	k.publish(0, a.event(t, "c"))
	k.publish(0, stuck)
	k.publish(0, a.event(t, "c"))
	k.publish(2, stuck)
	remove := fault(t, db, stuck, raise("53300"))
	r := start(t, Options{Lookup: workerSettings(db.WorkerURL), Open: k.open})
	// It also shows a worker that is stuck.
	eventually(t, "the lag of a stuck worker", func() bool {
		return maps.Equal(r.metrics(t).gauges, map[string]int64{"continuity_consumer_group_lag_messages 0": 2,
			"continuity_consumer_group_lag_messages 2": 1, "continuity_dead_letter_events test-dead": 0})
	})
	remove()
	k.send(2, "", []byte("bad"))
	eventually(t, "no lag and one dead letter", func() bool {
		return maps.Equal(r.metrics(t).gauges, map[string]int64{"continuity_consumer_group_lag_messages 0": 0,
			"continuity_consumer_group_lag_messages 2": 0, "continuity_dead_letter_events test-dead": 1})
	})
	// Three events were applied, about ten seconds after they were received. The repeat and the bad one add nothing.
	if lags := r.metrics(t).lags; lags.Count != 3 || lags.Sum < 29 || lags.Sum > 120 {
		t.Errorf("%d lags, %f seconds in total", lags.Count, lags.Sum)
	}
	if err := r.stop(t); err != nil {
		t.Fatal(err)
	}
	if g := r.metrics(t).gauges; len(g) != 0 {
		t.Errorf("a stopped worker reports %v", g)
	}
}

// The gateway's clock can be ahead of the worker's.
func TestAReceiptTimeInTheFutureGivesNoNegativeLag(t *testing.T) {
	db, k := setUp(t)
	a := newTenant(t, db)
	e := a.event(t, "c")
	db.QueryRow(t, "UPDATE continuityos.event_inbox SET received_at = now() + interval '1 hour' WHERE id = $1 RETURNING received_at",
		[]any{&e.ReceivedAt}, e.RecordID)
	k.publish(0, e)
	r := start(t, Options{Lookup: workerSettings(db.WorkerURL), Open: k.open})
	eventually(t, "the message", k.done)
	if lags := r.metrics(t).lags; lags.Count != 1 || lags.Sum != 0 || len(k.letters()) != 0 {
		t.Errorf("%d lags, %f seconds, dead letters %v", lags.Count, lags.Sum, k.letters())
	}
}
