//go:build integration

package app

import (
	"bytes"
	"context"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/AmarnathCKR/continuity-os/services/ingestion-gateway/internal/credential"
	"github.com/AmarnathCKR/continuity-os/services/internal/platform/testdb"
	"github.com/jackc/pgx/v5"
)

// The races between ingestion and a revocation (ADR-0008, section 2). The revocations are made by the
// control API's own code, so these tests also show that both services lock the same key.

// raceDeadline bounds every wait in this file. It is far more than any of them needs.
const raceDeadline = 30 * time.Second

// revocation is a run of the control API's revocation in its own process.
type revocation struct {
	// Closed when the process has exited. err and output may be read after that.
	done   chan struct{}
	err    error
	output bytes.Buffer
	errors bytes.Buffer
}

// startRevocation starts revoking p's credential. The process is killed if the test ends first.
func startRevocation(t *testing.T, p producer) *revocation {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), raceDeadline)
	r := &revocation{done: make(chan struct{})}
	cmd := exec.CommandContext(ctx, "node", "../../../control-api/integration/revoke-agent-credential.ts",
		p.scope.TenantID, p.credentialID, p.scope.UserID)
	cmd.Env = []string{"PATH=" + os.Getenv("PATH"), "TEST_APP_DATABASE_URL=" + p.db.AppURL}
	cmd.Stdout, cmd.Stderr = &r.output, &r.errors
	cmd.WaitDelay = 5 * time.Second
	if err := cmd.Start(); err != nil {
		cancel()
		t.Fatal(err)
	}
	go func() {
		r.err = cmd.Wait()
		close(r.done)
	}()
	t.Cleanup(func() { cancel(); <-r.done })
	return r
}

func (r *revocation) running() bool { return !closed(r.done) }

// wait returns once the revocation has succeeded, and fails the test if it did not.
func (r *revocation) wait(t *testing.T) {
	t.Helper()
	// The process is killed at its own deadline, so this always ends.
	<-r.done
	if r.err != nil {
		t.Fatalf("the revocation failed: %v\n%s", r.err, r.errors.String())
	}
	if got := strings.TrimSpace(r.output.String()); got != `{"status":"revoked"}` {
		t.Fatalf("the revocation printed %q", got)
	}
}

func closed(c <-chan struct{}) bool {
	select {
	case <-c:
		return true
	default:
		return false
	}
}

// connectAdmin returns a superuser connection that stays open until the test ends. Closing it rolls back
// a transaction left open.
func connectAdmin(t *testing.T, db testdb.DB) *pgx.Conn {
	t.Helper()
	ctx := raceContext(t)
	conn, err := pgx.Connect(ctx, db.AdminURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = conn.Close(ctx)
	})
	return conn
}

func raceContext(t *testing.T) context.Context {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), raceDeadline)
	t.Cleanup(cancel)
	return ctx
}

// role returns the user a database URL logs in as.
func role(t *testing.T, rawURL string) string {
	t.Helper()
	parsed, err := url.Parse(rawURL)
	if err != nil {
		t.Fatal(err)
	}
	return parsed.User.Username()
}

// waitForCredentialLock polls pg_locks until a session of databaseURL's role holds the credential's
// advisory lock in the given mode, or waits for it if granted is false. It returns the session's PID.
// observer must have no transaction open: pg_stat_activity does not change within one.
func waitForCredentialLock(t *testing.T, observer *pgx.Conn, credentialID, databaseURL, mode string, granted bool) int32 {
	t.Helper()
	ctx := raceContext(t)
	user := role(t, databaseURL)
	for {
		// objsubid is 2 for the two-integer form of the key.
		rows, err := observer.Query(ctx, `
SELECT l.pid FROM pg_locks AS l JOIN pg_stat_activity AS a ON a.pid = l.pid
WHERE l.locktype = 'advisory' AND l.classid = 2 AND l.objsubid = 2
  AND l.objid = continuityos.agent_credential_lock_key($1::uuid)::oid
  AND l.database = (SELECT oid FROM pg_database WHERE datname = current_database())
  AND l.mode = $2 AND l.granted = $3 AND a.usename = $4`, credentialID, mode, granted, user)
		if err != nil {
			t.Fatal(err)
		}
		pids, err := pgx.CollectRows(rows, pgx.RowTo[int32])
		if err != nil {
			t.Fatalf("waiting for %s to have %s (granted %v): %v", user, mode, granted, err)
		}
		if len(pids) == 1 {
			return pids[0]
		}
		if len(pids) > 1 {
			t.Fatalf("%d sessions of %s have %s, want 1", len(pids), user, mode)
		}
		select {
		case <-ctx.Done():
			t.Fatalf("no session of %s has %s (granted %v)", user, mode, granted)
		case <-time.After(5 * time.Millisecond):
		}
	}
}

// answer is what try returned in another goroutine.
type answer struct {
	reply
	err error
}

func (p producer) sendInBackground(events ...string) <-chan answer {
	answers := make(chan answer, 1)
	go func() {
		r, err := p.try(events...)
		answers <- answer{r, err}
	}()
	return answers
}

func waitForAnswer(t *testing.T, answers <-chan answer) reply {
	t.Helper()
	select {
	case a := <-answers:
		if a.err != nil {
			t.Fatal(a.err)
		}
		return a.reply
	case <-time.After(raceDeadline):
		t.Fatal("the batch got no answer")
	}
	return reply{}
}

// sibling is a producer with another credential of p's environment.
func (p producer) sibling(t *testing.T) producer {
	t.Helper()
	p.token = newToken()
	p.credentialID = p.db.CreateCredential(t, p.scope, credential.Hash(p.token), testdb.CredentialOptions{})
	return p
}

// A revocation waits for a batch that is already writing. The batch is accepted, and the next is not.
func TestARevocationWaitsForABatchBeingWritten(t *testing.T) {
	db := testdb.Get(t)
	address, _, _ := startWithOptions(t, gatewaySettings(db.IngestURL, "INGEST_REQUEST_TIMEOUT_MS", "20000"), Options{})
	p := newProducer(t, db, address, testdb.CredentialOptions{})
	other := p.sibling(t)
	observer, blocker := connectAdmin(t, db), connectAdmin(t, db)
	ctx := raceContext(t)

	// An uncommitted row with the batch's identity makes the gateway's INSERT wait inside its write
	// transaction, after it took the credential's lock.
	tx, err := blocker.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := tx.Exec(ctx, `
INSERT INTO continuityos.event_inbox (tenant_id, project_id, system_id, environment_id, credential_id,
  event_id, source, type, event_time, received_at, clock_skew, correlation_id, content_hash, envelope, data)
VALUES ($1, $2, $3, $4, $5, 'held', '/checkout', 'order.created', now(), now(), false, 'c-1',
  repeat('0', 64), '{}', '{}')`,
		p.scope.TenantID, p.scope.ProjectID, p.scope.SystemID, p.scope.EnvironmentID, other.credentialID); err != nil {
		t.Fatal(err)
	}

	batch := p.sendInBackground(event("held", `{"n":1}`))
	writer := waitForCredentialLock(t, observer, p.credentialID, db.IngestURL, "ShareLock", true)

	revoke := startRevocation(t, p)
	// The control API gives up on a lock after 1 second (DB_STATEMENT_TIMEOUT_MS in its TEST_ENV), so
	// from here to the rollback there are only quick checks.
	revoker := waitForCredentialLock(t, observer, p.credentialID, db.AppURL, "ExclusiveLock", false)
	var blockedByWriter bool
	if err := observer.QueryRow(ctx, `SELECT $1::integer = ANY(pg_blocking_pids($2::integer))`, writer, revoker).
		Scan(&blockedByWriter); err != nil {
		t.Fatal(err)
	}
	stillRunning := revoke.running()
	answered := len(batch) > 0
	if err := tx.Rollback(ctx); err != nil {
		t.Fatal(err)
	}
	if !blockedByWriter {
		t.Error("the revocation waits for something other than the batch")
	}
	if !stillRunning {
		t.Error("the revocation finished while the batch held the lock")
	}
	if answered {
		t.Error("the batch was answered while its INSERT was blocked")
	}

	if r := waitForAnswer(t, batch); r.Status != http.StatusOK || r.Body.Accepted != 1 {
		t.Fatalf("the batch that held the lock got %d %s", r.Status, r.Raw)
	}
	revoke.wait(t)
	if r := p.send(t, event("next", `{"n":2}`)); r.Status != http.StatusUnauthorized || r.Code != "UNAUTHENTICATED" {
		t.Fatalf("the batch after the revocation got %d %s", r.Status, r.Raw)
	}
	if stored, queued := p.rows(t); stored != 1 || queued != 1 {
		t.Fatalf("%d events stored and %d queued, want 1 and 1", stored, queued)
	}
}

// A batch that passed the first lookup waits for a revocation that has the lock, then sees it.
func TestABatchWaitsForARevocationAndIsRefused(t *testing.T) {
	db := testdb.Get(t)
	address, logs, _ := startWithOptions(t, gatewaySettings(db.IngestURL, "INGEST_REQUEST_TIMEOUT_MS", "20000"), Options{})
	p := newProducer(t, db, address, testdb.CredentialOptions{})
	other := p.sibling(t)
	observer, revoker := connectAdmin(t, db), connectAdmin(t, db)
	ctx := raceContext(t)

	// The control API's process cannot be paused before its commit, so this is its transaction by hand.
	tx, err := revoker.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(2, continuityos.agent_credential_lock_key($1::uuid))`,
		p.credentialID); err != nil {
		t.Fatal(err)
	}
	if _, err := tx.Exec(ctx, `UPDATE continuityos.agent_credentials SET revoked_at = now(), revoked_by = $2 WHERE id = $1`,
		p.credentialID, p.scope.UserID); err != nil {
		t.Fatal(err)
	}

	// Waiting for the lock shows that the batch passed the first lookup, which takes none.
	batch := p.sendInBackground(event("late", `{"n":1}`))
	waitForCredentialLock(t, observer, p.credentialID, db.IngestURL, "ShareLock", false)

	// The lock is one credential's: another one of the environment is not held up.
	if r := waitForAnswer(t, other.sendInBackground(event("other", `{"n":1}`))); r.Status != http.StatusOK || r.Body.Accepted != 1 {
		t.Errorf("another credential got %d %s", r.Status, r.Raw)
	}
	if len(batch) > 0 {
		t.Error("the batch was answered while the revocation held the lock")
	}
	if err := tx.Commit(ctx); err != nil {
		t.Fatal(err)
	}

	if r := waitForAnswer(t, batch); r.Status != http.StatusUnauthorized || r.Code != "UNAUTHENTICATED" {
		t.Fatalf("the batch that waited got %d %s", r.Status, r.Raw)
	}
	if !strings.Contains(logs.String(), `"cause_code":"credential_revoked"`) {
		t.Error("the reason for the 401 was not logged")
	}
	if stored, queued := p.rows(t); stored != 0 || queued != 0 {
		t.Fatalf("%d events stored and %d queued, want none", stored, queued)
	}
}

// requestsAfterRevocation is how many requests each stream starts after the revocation returned.
const requestsAfterRevocation = 5

// stream is several goroutines sending batches of new events with one credential, without pause, until
// each has sent requestsAfterRevocation requests after the revocation returned.
type stream struct {
	p producer
	// The status of every request started after the revocation returned. Before that a 200 is always
	// right, and a 401 only if this is 401.
	wantAfter int
	// Closed when the revocation returned.
	returned <-chan struct{}
	stop     chan struct{}
	done     chan struct{}

	mu sync.Mutex
	// Record IDs of the events reported accepted.
	accepted map[string]bool
	batches  int
	problems []string
}

const streamSenders = 4

func startStream(t *testing.T, p producer, returned <-chan struct{}, wantAfter int) *stream {
	t.Helper()
	s := &stream{
		p: p, wantAfter: wantAfter, returned: returned,
		stop: make(chan struct{}), done: make(chan struct{}), accepted: map[string]bool{},
	}
	var senders sync.WaitGroup
	for i := range streamSenders {
		senders.Add(1)
		go func() {
			defer senders.Done()
			s.run(i)
		}()
	}
	go func() { senders.Wait(); close(s.done) }()
	// Before the gateway stops, as cleanups run in reverse.
	t.Cleanup(func() { close(s.stop); <-s.done })
	return s
}

func (s *stream) run(sender int) {
	after := 0
	for n := 0; after < requestsAfterRevocation && !closed(s.stop); n++ {
		// Read before the request starts, so it is true only for requests started after the return.
		startedAfter := closed(s.returned)
		if startedAfter {
			after++
		}
		id := fmt.Sprintf("%s-%d-%d", s.p.credentialID, sender, n)
		r, err := s.p.try(event(id+"-a", `{"n":1}`), event(id+"-b", `{"n":2}`))
		if err != nil {
			s.problem("a request failed: %v", err)
			return
		}
		switch {
		case startedAfter && r.Status != s.wantAfter:
			s.problem("a request started after the revocation got %d %s, want %d", r.Status, r.Raw, s.wantAfter)
		case r.Status == http.StatusUnauthorized && s.wantAfter == http.StatusUnauthorized:
		case r.Status != http.StatusOK || r.Body.Accepted != 2:
			s.problem("a batch got %d %s", r.Status, r.Raw)
		}
		s.record(r)
		if r.Status != http.StatusOK && !startedAfter {
			// The revocation has committed but its process has not exited yet. Each 401 closes its
			// connection, so sending on without pause would only use up local ports.
			select {
			case <-s.returned:
			case <-s.stop:
			}
		}
	}
}

func (s *stream) record(r reply) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if r.Status == http.StatusOK {
		s.batches++
	}
	for _, item := range r.Body.Items {
		if item.Status == "accepted" {
			s.accepted[item.RecordID] = true
		}
	}
}

func (s *stream) problem(format string, args ...any) {
	s.mu.Lock()
	defer s.mu.Unlock()
	// The first few are enough to see what went wrong.
	if len(s.problems) < 5 {
		s.problems = append(s.problems, fmt.Sprintf(format, args...))
	}
}

func (s *stream) acceptedBatches() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.batches
}

// waitForBatches returns once n batches were accepted.
func (s *stream) waitForBatches(t *testing.T, n int) {
	t.Helper()
	deadline := time.After(raceDeadline)
	for s.acceptedBatches() < n {
		select {
		case <-s.done:
			t.Fatalf("the senders stopped early: %v", s.problems)
		case <-deadline:
			t.Fatalf("only %d batches were accepted", s.acceptedBatches())
		case <-time.After(5 * time.Millisecond):
		}
	}
}

// finish waits for the senders, then checks that what they were told matches what is stored: every event
// reported accepted, and no other.
func (s *stream) finish(t *testing.T) {
	t.Helper()
	select {
	case <-s.done:
	case <-time.After(raceDeadline):
		t.Fatal("the senders did not finish")
	}
	for _, problem := range s.problems {
		t.Error(problem)
	}
	conn := connectAdmin(t, s.p.db)
	rows, err := conn.Query(raceContext(t),
		`SELECT id::text FROM continuityos.event_inbox WHERE credential_id = $1`, s.p.credentialID)
	if err != nil {
		t.Fatal(err)
	}
	ids, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		t.Fatal(err)
	}
	unreported := 0
	for _, id := range ids {
		if !s.accepted[id] {
			unreported++
		}
	}
	// Record IDs are unique, so equal sizes and no unreported row mean the two sets are equal.
	if unreported > 0 || len(ids) != len(s.accepted) {
		t.Errorf("%d events stored, %d of them never reported; %d reported accepted",
			len(ids), unreported, len(s.accepted))
	}
	if stored, queued := s.p.rows(t); queued != stored {
		t.Errorf("%d events stored but %d queued", stored, queued)
	}
}

// startUnlimited starts a gateway whose rate limits no test here can reach.
func startUnlimited(t *testing.T, db testdb.DB) string {
	t.Helper()
	const events, bytes = "1000000", "17179869184"
	address, _, _ := startWithOptions(t, gatewaySettings(db.IngestURL,
		"INGEST_REQUESTS_PER_ADDRESS_PER_MINUTE", events, "INGEST_RATE_LIMIT_PER_MINUTE", events,
		"TENANT_INGEST_RATE_PER_MINUTE", events, "INGEST_BYTES_PER_MINUTE", bytes,
		"TENANT_INGEST_BYTES_PER_MINUTE", bytes, "INGEST_GLOBAL_BYTES_PER_MINUTE", bytes,
		"INGEST_MAX_CONCURRENT_REQUESTS", "64", "INGEST_REQUEST_TIMEOUT_MS", "20000"), Options{})
	return address
}

// Once a revocation returns, nothing more is stored with the credential, however busy it was.
func TestNothingIsStoredAfterARevocationDuringIngestion(t *testing.T) {
	db := testdb.Get(t)
	address := startUnlimited(t, db)
	p := newProducer(t, db, address, testdb.CredentialOptions{})

	returned := make(chan struct{})
	s := startStream(t, p, returned, http.StatusUnauthorized)
	s.waitForBatches(t, 20)
	before := s.acceptedBatches()
	revoke := startRevocation(t, p)
	revoke.wait(t)
	storedAtReturn, _ := p.rows(t)
	close(returned)

	s.finish(t)
	if stored, _ := p.rows(t); stored != storedAtReturn {
		t.Errorf("%d events stored when the revocation returned, %d in the end", storedAtReturn, stored)
	}
	// Otherwise the revocation did not race with anything.
	if s.acceptedBatches() <= before {
		t.Error("no batch was accepted while the revocation ran")
	}
}

// Another credential of the same environment keeps sending through the revocation, without one refusal.
func TestARevocationDoesNotAffectAnotherCredential(t *testing.T) {
	db := testdb.Get(t)
	address := startUnlimited(t, db)
	p := newProducer(t, db, address, testdb.CredentialOptions{})
	other := p.sibling(t)

	returned := make(chan struct{})
	revoked := startStream(t, p, returned, http.StatusUnauthorized)
	kept := startStream(t, other, returned, http.StatusOK)
	revoked.waitForBatches(t, 10)
	kept.waitForBatches(t, 10)
	before := kept.acceptedBatches()
	startRevocation(t, p).wait(t)
	during := kept.acceptedBatches()
	close(returned)

	revoked.finish(t)
	kept.finish(t)
	if during <= before {
		t.Error("the other credential had no batch accepted while the revocation ran")
	}
	if after := kept.acceptedBatches() - during; after < streamSenders*requestsAfterRevocation {
		t.Errorf("the other credential had %d batches accepted after the revocation, want at least %d",
			after, streamSenders*requestsAfterRevocation)
	}
}

// A revocation that cannot get the lock in time fails, and never reports a revocation that did not happen.
func TestARevocationThatTimesOutFailsAndChangesNothing(t *testing.T) {
	db := testdb.Get(t)
	address, _, _ := startWithOptions(t, gatewaySettings(db.IngestURL), Options{})
	p := newProducer(t, db, address, testdb.CredentialOptions{})
	holder := connectAdmin(t, db)
	ctx := raceContext(t)
	tx, err := holder.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock_shared(2, continuityos.agent_credential_lock_key($1::uuid))`,
		p.credentialID); err != nil {
		t.Fatal(err)
	}
	revoke := startRevocation(t, p)
	<-revoke.done
	if revoke.err == nil || strings.Contains(revoke.output.String(), "revoked") {
		t.Fatalf("the revocation reported success without the lock: %s", revoke.output.String())
	}
	if err := tx.Rollback(ctx); err != nil {
		t.Fatal(err)
	}
	if r := p.send(t, event("after", `{"n":1}`)); r.Status != http.StatusOK || r.Body.Accepted != 1 {
		t.Fatalf("a batch after the failed revocation got %d %s", r.Status, r.Raw)
	}
}

// A batch whose time runs out while it waits for the lock gets 503 and stores nothing.
func TestABatchThatTimesOutWaitingForTheLockStoresNothing(t *testing.T) {
	db := testdb.Get(t)
	address, _, _ := startWithOptions(t, gatewaySettings(db.IngestURL, "INGEST_REQUEST_TIMEOUT_MS", "500"), Options{})
	p := newProducer(t, db, address, testdb.CredentialOptions{})
	holder := connectAdmin(t, db)
	ctx := raceContext(t)
	tx, err := holder.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(2, continuityos.agent_credential_lock_key($1::uuid))`,
		p.credentialID); err != nil {
		t.Fatal(err)
	}
	if r := p.send(t, event("held", `{"n":1}`)); r.Status != http.StatusServiceUnavailable || r.Code != "UNAVAILABLE" {
		t.Fatalf("got %d %s", r.Status, r.Raw)
	}
	if err := tx.Rollback(ctx); err != nil {
		t.Fatal(err)
	}
	if stored, queued := p.rows(t); stored != 0 || queued != 0 {
		t.Fatalf("%d events stored and %d queued, want none", stored, queued)
	}
}

// A producer that hangs up while its batch is being written is not reported as a database failure.
func TestAHangUpDuringTheWriteIsNotADatabaseFailure(t *testing.T) {
	db := testdb.Get(t)
	address, logs, _ := startWithOptions(t, gatewaySettings(db.IngestURL, "INGEST_REQUEST_TIMEOUT_MS", "20000"), Options{})
	p := newProducer(t, db, address, testdb.CredentialOptions{})
	observer, holder := connectAdmin(t, db), connectAdmin(t, db)
	ctx := raceContext(t)
	tx, err := holder.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(2, continuityos.agent_credential_lock_key($1::uuid))`,
		p.credentialID); err != nil {
		t.Fatal(err)
	}
	client, hangUp := context.WithCancel(ctx)
	r, _ := http.NewRequestWithContext(client, http.MethodPost, "http://"+address+"/ingest/v1/events",
		strings.NewReader(`{"events":[`+event("gone", `{}`)+`]}`))
	r.Header.Set("Content-Type", "application/json")
	r.Header.Set("Authorization", "Bearer "+p.token)
	done := make(chan struct{})
	go func() {
		defer close(done)
		if response, err := http.DefaultClient.Do(r); err == nil {
			_ = response.Body.Close()
		}
	}()
	waitForCredentialLock(t, observer, p.credentialID, db.IngestURL, "ShareLock", false)
	hangUp()
	<-done
	for !strings.Contains(logs.String(), `"cause_code":"client_closed"`) {
		select {
		case <-ctx.Done():
			t.Fatalf("the hang-up was not logged as client_closed: %s", logs.String())
		case <-time.After(5 * time.Millisecond):
		}
	}
	if err := tx.Rollback(ctx); err != nil {
		t.Fatal(err)
	}
	if stored, _ := p.rows(t); stored != 0 {
		t.Fatalf("%d events stored, want none", stored)
	}
}
