//go:build integration

package relay

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"maps"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/AmarnathCKR/continuity-os/services/ingestion-gateway/internal/database"
	"github.com/AmarnathCKR/continuity-os/services/ingestion-gateway/internal/testdb"
	"github.com/jackc/pgx/v5"
	sdkmetric "go.opentelemetry.io/otel/sdk/metric"
	"go.opentelemetry.io/otel/sdk/metric/metricdata"
)

// These tests drain the queue of the whole database, so they do not run in parallel, and `make test-integration`
// gives this package a database of its own.

const waitLimit = 20 * time.Second

var fast = Intervals{Standby: 20 * time.Millisecond, Backlog: 20 * time.Millisecond, FirstBackoff: 20 * time.Millisecond, LongestBackoff: 100 * time.Millisecond}

func eventually(t *testing.T, what string, condition func() bool) {
	t.Helper()
	deadline := time.Now().Add(waitLimit)
	for !condition() {
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting: %s", what)
		}
		time.Sleep(5 * time.Millisecond)
	}
}

type buffer struct {
	mu  sync.Mutex
	out bytes.Buffer
}

func (b *buffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.out.Write(p)
}

func (b *buffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.out.String()
}

// stream is a broker in memory. judge decides each message's fate; nil confirms everything.
type stream struct {
	mu        sync.Mutex
	judge     func(Message) error
	confirmed []Message
	calls     int
	closed    int
}

func (s *stream) Publish(_ context.Context, messages []Message) []error {
	s.mu.Lock()
	judge := s.judge
	s.calls++
	s.mu.Unlock()
	results := make([]error, len(messages))
	for i, m := range messages {
		if judge != nil {
			results[i] = judge(m)
		}
		if results[i] == nil {
			s.mu.Lock()
			s.confirmed = append(s.confirmed, m)
			s.mu.Unlock()
		}
	}
	return results
}

func (s *stream) Close() { s.mu.Lock(); s.closed++; s.mu.Unlock() }

func (s *stream) set(judge func(Message) error) { s.mu.Lock(); s.judge = judge; s.mu.Unlock() }

func (s *stream) callCount() int { s.mu.Lock(); defer s.mu.Unlock(); return s.calls }

func (s *stream) recordIDs() []string {
	s.mu.Lock()
	defer s.mu.Unlock()
	ids := []string{}
	for _, m := range s.confirmed {
		ids = append(ids, m.RecordID)
	}
	return ids
}

func relaySettings(databaseURL string, overrides ...string) func(string) (string, bool) {
	env := map[string]string{
		"APP_ENV": "test", "APP_VERSION": "test", "LOG_LEVEL": "debug", "RELAY_DATABASE_URL": databaseURL,
		"RELAY_BATCH_SIZE": "10", "RELAY_POLL_INTERVAL_MS": "20", "RELAY_PRODUCE_TIMEOUT_MS": "2000", "RELAY_MAX_ATTEMPTS": "5",
		"KAFKA_BROKERS": "127.0.0.1:9092", "KAFKA_CLIENT_ID": "test", "KAFKA_TOPIC_EVENTS": "test",
		"KAFKA_ACKS": "all", "KAFKA_AUTO_CREATE_TOPICS": "false",
	}
	for i := 0; i+1 < len(overrides); i += 2 {
		env[overrides[i]] = overrides[i+1]
	}
	return func(name string) (string, bool) { v, ok := env[name]; return v, ok }
}

type running struct {
	logs   *buffer
	reader *sdkmetric.ManualReader
	stop   func() error
}

// startRelay runs a relay until the test ends, or until stop.
func startRelay(t *testing.T, lookup func(string) (string, bool), newPublisher func() (Publisher, error)) running {
	t.Helper()
	r := running{logs: &buffer{}, reader: sdkmetric.NewManualReader()}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() {
		done <- Run(ctx, Options{Lookup: lookup, Output: r.logs, NewPublisher: newPublisher, Intervals: &fast,
			MeterProvider: sdkmetric.NewMeterProvider(sdkmetric.WithReader(r.reader))})
	}()
	r.stop = sync.OnceValue(func() error {
		cancel()
		select {
		case err := <-done:
			return err
		case <-time.After(waitLimit):
			return errors.New("the relay did not stop")
		}
	})
	t.Cleanup(func() {
		if err := r.stop(); err != nil {
			t.Errorf("the relay ended with %v\n%s", err, r.logs)
		}
	})
	return r
}

func (r running) gauges(t *testing.T) map[string]float64 {
	t.Helper()
	var collected metricdata.ResourceMetrics
	if err := r.reader.Collect(context.Background(), &collected); err != nil {
		t.Fatal(err)
	}
	out := map[string]float64{}
	for _, scope := range collected.ScopeMetrics {
		for _, m := range scope.Metrics {
			switch data := m.Data.(type) {
			case metricdata.Gauge[int64]:
				out[m.Name] = float64(data.DataPoints[0].Value)
			case metricdata.Gauge[float64]:
				out[m.Name] = data.DataPoints[0].Value
			case metricdata.Sum[int64]:
				for _, p := range data.DataPoints {
					result, _ := p.Attributes.Value("result")
					out[m.Name+" "+result.AsString()] = float64(p.Value)
				}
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

// store adds an event as the gateway does: the event and its queue row. It returns the record ID. text goes into
// every attribute that a producer chooses.
func (p tenant) store(t *testing.T, eventTime, text string) string {
	t.Helper()
	var id string
	p.db.QueryRow(t, `
WITH e AS (
  INSERT INTO continuityos.event_inbox (tenant_id, project_id, system_id, environment_id, credential_id, event_id, source,
    type, event_time, received_at, clock_skew, correlation_id, content_hash, envelope, data)
  VALUES ($1, $2, $3, $4, $5, 'id-' || $7 || gen_random_uuid(), '/s-' || $7, 'order.created', $6::text::timestamptz, now(), false,
    'c-' || $7, repeat('0', 64), '{"note":"secret-envelope"}', '{"note":"secret-data"}')
  RETURNING id, tenant_id
), q AS (INSERT INTO continuityos.event_outbox (record_id, tenant_id) SELECT id, tenant_id FROM e)
SELECT id::text FROM e`, []any{&id}, p.TenantID, p.ProjectID, p.SystemID, p.EnvironmentID, p.credentialID, eventTime, text)
	return id
}

const ordinary = "2026-12-22T10:00:00.000001Z"

type queueRow struct {
	Attempts int
	Parked   bool
}

func queue(t *testing.T, db testdb.DB) map[string]queueRow {
	t.Helper()
	var raw []byte
	db.QueryRow(t, `SELECT coalesce(json_object_agg(record_id, json_build_object('Attempts', publish_attempts, 'Parked', parked_at IS NOT NULL)), '{}')
FROM continuityos.event_outbox`, []any{&raw})
	rows := map[string]queueRow{}
	if err := json.Unmarshal(raw, &rows); err != nil {
		t.Fatal(err)
	}
	return rows
}

// setUp empties the queue, which earlier tests may have left parked rows in.
func setUp(t *testing.T) testdb.DB {
	t.Helper()
	db := testdb.Get(t)
	db.Exec(t, "DELETE FROM continuityos.event_outbox")
	return db
}

func one(s *stream) func() (Publisher, error) { return func() (Publisher, error) { return s, nil } }

func sorted(ids []string) []string { return slices.Sorted(slices.Values(ids)) }

func TestEveryOrganizationsEventsArePublishedOnceAndLeaveTheQueue(t *testing.T) {
	db := setUp(t)
	a, b := newTenant(t, db), newTenant(t, db)
	var stored []string
	// More than two claims.
	for range 12 {
		stored = append(stored, a.store(t, ordinary, "x"), b.store(t, ordinary, "x"))
	}
	s := &stream{}
	r := startRelay(t, relaySettings(db.RelayURL), one(s))
	eventually(t, "an empty queue", func() bool { return len(queue(t, db)) == 0 })
	// Also what arrives later.
	stored = append(stored, a.store(t, ordinary, "x"))
	eventually(t, "the later event", func() bool { return len(queue(t, db)) == 0 })
	if got := s.recordIDs(); !slices.Equal(sorted(got), sorted(stored)) {
		t.Fatalf("published %d of %d events", len(got), len(stored))
	}
	for _, m := range s.confirmed {
		var value map[string]string
		if err := json.Unmarshal(m.Value, &value); err != nil {
			t.Fatal(err)
		}
		owner := a
		if value["tenantid"] == b.TenantID {
			owner = b
		}
		if value["tenantid"] != owner.TenantID || value["projectid"] != owner.ProjectID || value["systemid"] != owner.SystemID ||
			value["environmentid"] != owner.EnvironmentID || value["cosrecordid"] != m.RecordID || value["time"] != ordinary {
			t.Fatalf("value %s", m.Value)
		}
		if string(m.Key) != owner.TenantID+":c-x" || strings.Contains(string(m.Value), "secret-") {
			t.Fatalf("key %s, value %s", m.Key, m.Value)
		}
	}
	// Counted once the commit has returned, which can be after another session sees it.
	eventually(t, "25 published events in the metrics", func() bool {
		return r.gauges(t)["continuity_outbox_events_total published"] == 25
	})
}

// One row that can never be published, before and among other organizations' rows, is parked. The rest go out.
func TestAnUnpublishableRowIsParkedAndHoldsUpNobody(t *testing.T) {
	db := setUp(t)
	a, b := newTenant(t, db), newTenant(t, db)
	// The gateway refuses such a time; only a superuser can store it.
	unreadable := a.store(t, "0001-01-01 00:00:00+00 BC", "private-text")
	endless := a.store(t, "infinity", "private-text")
	refused := b.store(t, ordinary, "private-text")
	s := &stream{judge: func(m Message) error {
		if m.RecordID == refused {
			return &RejectedError{Reason: "MESSAGE_TOO_LARGE"}
		}
		return nil
	}}
	var good []string
	for range 15 {
		good = append(good, a.store(t, ordinary, "x"), b.store(t, ordinary, "x"))
	}
	r := startRelay(t, relaySettings(db.RelayURL), one(s))
	parked := queueRow{Attempts: 5, Parked: true}
	want := map[string]queueRow{unreadable: parked, endless: parked, refused: parked}
	eventually(t, "three parked rows", func() bool { return maps.Equal(queue(t, db), want) })
	if got := s.recordIDs(); !slices.Equal(sorted(got), sorted(good)) {
		t.Fatalf("published %d of %d good events", len(got), len(good))
	}
	// Parked rows are left alone, and later events still go out.
	later := b.store(t, ordinary, "x")
	eventually(t, "the later event", func() bool { return slices.Contains(s.recordIDs(), later) })
	if got := queue(t, db); !maps.Equal(got, want) {
		t.Fatalf("queue %v", got)
	}
	eventually(t, "the gauges", func() bool {
		g := r.gauges(t)
		return g["continuity_outbox_parked_events"] == 3 && g["continuity_outbox_waiting_events"] == 0
	})
	eventually(t, "3 parked events after 12 failures in the metrics", func() bool {
		g := r.gauges(t)
		return g["continuity_outbox_events_total parked"] == 3 && g["continuity_outbox_events_total failed"] == 12
	})

	// The log names the row and the reason, and nothing the producer wrote.
	logs := r.logs.String()
	for _, needed := range []string{unreadable, refused, `"reason":"invalid_event_time"`, `"reason":"MESSAGE_TOO_LARGE"`} {
		if !strings.Contains(logs, needed) {
			t.Errorf("the log lacks %s", needed)
		}
	}
	if strings.Contains(logs, "private-text") || strings.Contains(logs, "secret-") {
		t.Error("the log holds event content")
	}

	// An operator unparks a row: it gets its attempts again.
	s.set(nil)
	db.Exec(t, "UPDATE continuityos.event_outbox SET publish_attempts = 0, parked_at = NULL WHERE record_id = $1", refused)
	eventually(t, "the unparked event", func() bool { return slices.Contains(s.recordIDs(), refused) })
}

// While the broker is unavailable, nothing counts against a row, however long it lasts. What was confirmed is
// kept, and everything drains afterwards.
func TestAnOutageParksNothing(t *testing.T) {
	db := setUp(t)
	a := newTenant(t, db)
	first := a.store(t, ordinary, "x")
	s := &stream{judge: func(m Message) error {
		if m.RecordID == first {
			return nil
		}
		return errors.New("broker down")
	}}
	var rest []string
	for range 15 {
		rest = append(rest, a.store(t, ordinary, "x"))
	}
	r := startRelay(t, relaySettings(db.RelayURL, "RELAY_MAX_ATTEMPTS", "5"), one(s))
	eventually(t, "more failed claims than a row has attempts", func() bool { return s.callCount() >= 7 })
	rows := queue(t, db)
	if len(rows) != 15 {
		t.Fatalf("%d rows wait, want 15: the confirmed one must be gone", len(rows))
	}
	for id, row := range rows {
		if row != (queueRow{}) {
			t.Errorf("%s: %+v", id, row)
		}
	}
	eventually(t, "the backlog gauge", func() bool {
		g := r.gauges(t)
		return g["continuity_outbox_waiting_events"] == 15 && g["continuity_outbox_oldest_event_age_seconds"] > 0
	})
	s.set(nil)
	eventually(t, "an empty queue", func() bool { return len(queue(t, db)) == 0 })
	if got := s.recordIDs(); !slices.Equal(sorted(got), sorted(append(rest, first))) {
		t.Fatalf("published %d events", len(got))
	}
	if s.closed < 7 {
		t.Errorf("%d publishers were closed; each failure must start a new one", s.closed)
	}
	if !strings.Contains(r.logs.String(), "Kafka is unavailable") || !strings.Contains(r.logs.String(), "Kafka is available again") {
		t.Errorf("logs %s", r.logs)
	}
}

// relayPIDs are the sessions of the relay's role, the leader's first.
func relayPIDs(t *testing.T, db testdb.DB) (leader int, all int) {
	t.Helper()
	db.QueryRow(t, `
SELECT coalesce((SELECT l.pid FROM pg_locks l WHERE l.locktype = 'advisory' AND l.classid = 1 AND l.objid = 0 AND l.granted
    AND l.database = (SELECT oid FROM pg_database WHERE datname = current_database())), 0),
  (SELECT count(*) FROM pg_stat_activity WHERE usename = 'continuityos_relay' AND datname = current_database())`,
		[]any{&leader, &all})
	return leader, all
}

func TestOnlyOneRelayPublishesAndAnotherTakesOver(t *testing.T) {
	db := setUp(t)
	a := newTenant(t, db)
	s1, s2 := &stream{}, &stream{}
	r1 := startRelay(t, relaySettings(db.RelayURL), one(s1))
	eventually(t, "the first relay to lead", func() bool { return strings.Contains(r1.logs.String(), `"leading"`) })
	r2 := startRelay(t, relaySettings(db.RelayURL), one(s2))
	eventually(t, "the second relay to stand by", func() bool { return strings.Contains(r2.logs.String(), "standing by") })
	for range 30 {
		a.store(t, ordinary, "x")
	}
	eventually(t, "an empty queue", func() bool { return len(queue(t, db)) == 0 })
	if len(s1.recordIDs()) != 30 || s2.callCount() != 0 {
		t.Fatalf("the leader published %d, the standby %d", len(s1.recordIDs()), len(s2.recordIDs()))
	}
	// A standby knows no backlog, so it reports none.
	if g := r2.gauges(t); len(g) != 0 {
		t.Errorf("the standby reports %v", g)
	}

	// The leader loses its session, as when its process or its network dies.
	leader, sessions := relayPIDs(t, db)
	if sessions != 2 {
		t.Fatalf("%d relay sessions", sessions)
	}
	db.Exec(t, "SELECT pg_terminate_backend($1)", leader)
	eventually(t, "a new leader", func() bool { next, _ := relayPIDs(t, db); return next != 0 && next != leader })
	a.store(t, ordinary, "x")
	eventually(t, "an empty queue", func() bool { return len(queue(t, db)) == 0 })
	if total := len(s1.recordIDs()) + len(s2.recordIDs()); total != 31 {
		t.Fatalf("%d events published, want 31", total)
	}
	// Whoever leads now, a clean stop hands over as well.
	now, _ := relayPIDs(t, db)
	if err := r1.stop(); err != nil {
		t.Fatal(err)
	}
	eventually(t, "the second relay alone", func() bool {
		next, sessions := relayPIDs(t, db)
		return next != 0 && sessions == 1
	})
	a.store(t, ordinary, "x")
	eventually(t, "an empty queue", func() bool { return len(queue(t, db)) == 0 })
	if total := len(s1.recordIDs()) + len(s2.recordIDs()); total != 32 {
		t.Fatalf("%d events published, want 32 (leader was %d)", total, now)
	}
}

// Kafka has the message, and the relay loses its database session before the row is deleted: the event is
// published again, and nothing is lost.
func TestACrashAfterPublishingRepeatsTheEvent(t *testing.T) {
	db := setUp(t)
	id := newTenant(t, db).store(t, ordinary, "x")
	admin, err := pgx.Connect(context.Background(), db.AdminURL)
	if err != nil {
		t.Fatal(err)
	}
	defer admin.Close(context.Background())
	lock, err := admin.Begin(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	// It lets the relay claim rows and stops it from deleting them.
	if _, err := lock.Exec(context.Background(), "LOCK TABLE continuityos.event_outbox IN SHARE MODE"); err != nil {
		t.Fatal(err)
	}
	s := &stream{}
	startRelay(t, relaySettings(db.RelayURL), one(s))
	eventually(t, "the first publication", func() bool { return len(s.recordIDs()) == 1 })
	leader, _ := relayPIDs(t, db)
	db.Exec(t, "SELECT pg_terminate_backend($1)", leader)
	eventually(t, "the session to end", func() bool { now, _ := relayPIDs(t, db); return now != leader })
	if err := lock.Rollback(context.Background()); err != nil {
		t.Fatal(err)
	}
	eventually(t, "an empty queue", func() bool { return len(queue(t, db)) == 0 })
	if got := s.recordIDs(); len(got) < 2 || got[0] != id || got[1] != id {
		t.Fatalf("published %v, want %s at least twice", got, id)
	}
}

// Stopping the relay lets a claim in progress finish, so its rows are not published twice.
func TestAShutdownFinishesTheClaim(t *testing.T) {
	db := setUp(t)
	newTenant(t, db).store(t, ordinary, "x")
	entered, release := make(chan struct{}), make(chan struct{})
	s := &stream{judge: func(Message) error { close(entered); <-release; return nil }}
	r := startRelay(t, relaySettings(db.RelayURL), one(s))
	select {
	case <-entered:
	case <-time.After(waitLimit):
		t.Fatal("nothing was published")
	}
	stopped := make(chan error, 1)
	go func() { stopped <- r.stop() }()
	select {
	case <-stopped:
		t.Fatal("the relay stopped in the middle of a claim")
	case <-time.After(100 * time.Millisecond):
	}
	close(release)
	if err := <-stopped; err != nil {
		t.Fatal(err)
	}
	if rows := queue(t, db); len(rows) != 0 {
		t.Fatalf("the queue still holds %v", rows)
	}
}

func TestTheRelayDoesNotStartWithAnUnsafeSession(t *testing.T) {
	db := setUp(t)
	for name, c := range map[string]struct{ url, want string }{
		"another role":            {db.WorkerURL, "logged in as continuityos_worker"},
		"the superuser":           {db.AdminURL, "superuser"},
		"no transaction limit":    {testdb.WithOptions(t, db.RelayURL, "-c transaction_timeout=0"), "transaction_timeout is 0"},
		"too long a transaction":  {testdb.WithOptions(t, db.RelayURL, "-c transaction_timeout=16s"), "transaction_timeout is 16000"},
		"shorter than Kafka's":    {testdb.WithOptions(t, db.RelayURL, "-c transaction_timeout=3s"), "transaction_timeout is 3000"},
		"a database that is down": {"postgresql://continuityos_relay:pw-not-real@127.0.0.1:1/x", "Is it running?"},
	} {
		t.Run(name, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(context.Background(), waitLimit)
			defer cancel()
			err := Run(ctx, Options{Lookup: relaySettings(c.url), Output: &buffer{}, NewPublisher: one(&stream{})})
			if err == nil || !strings.Contains(err.Error(), c.want) || strings.Contains(err.Error(), "pw-not-real") {
				t.Fatalf("got %v, want %q", err, c.want)
			}
			var unsafe *database.UnsafeSessionError
			if name != "a database that is down" && !errors.As(err, &unsafe) {
				t.Errorf("%T is not an UnsafeSessionError", err)
			}
		})
	}
}

// A count of the backlog that takes too long is given up, and the connection, with its leadership, stays.
func TestASlowBacklogCountDoesNotEndTheSession(t *testing.T) {
	db := setUp(t)
	newTenant(t, db).store(t, ordinary, "x")
	ctx, cancel := context.WithTimeout(context.Background(), waitLimit)
	defer cancel()
	conn, err := connect(ctx, db.RelayURL, time.Second)
	if err != nil {
		t.Fatal(err)
	}
	defer closeConn(conn)
	if leading, err := lead(ctx, conn); err != nil || !leading {
		t.Fatalf("leading %v, %v", leading, err)
	}
	admin, err := pgx.Connect(ctx, db.AdminURL)
	if err != nil {
		t.Fatal(err)
	}
	defer admin.Close(ctx)
	lock, err := admin.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	// Waiting for a lock takes as long as reading a queue of any length.
	if _, err := lock.Exec(ctx, "LOCK TABLE continuityos.event_outbox IN ACCESS EXCLUSIVE MODE"); err != nil {
		t.Fatal(err)
	}
	if _, ok, err := queryBacklog(ctx, conn, 50*time.Millisecond); ok || err != nil {
		t.Fatalf("ok %v, %v", ok, err)
	}
	if err := lock.Rollback(ctx); err != nil {
		t.Fatal(err)
	}
	if b, ok, err := queryBacklog(ctx, conn, 5*time.Second); !ok || err != nil || b.Waiting != 1 {
		t.Fatalf("%+v, ok %v, %v", b, ok, err)
	}
	if leader, _ := relayPIDs(t, db); leader != int(conn.PgConn().PID()) {
		t.Errorf("the leadership was lost: %d", leader)
	}
}
