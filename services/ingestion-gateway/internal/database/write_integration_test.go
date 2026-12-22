//go:build integration

package database

import (
	"context"
	"errors"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/AmarnathCKR/continuity-os/services/ingestion-gateway/internal/credential"
	"github.com/AmarnathCKR/continuity-os/services/internal/platform/postgres"
	"github.com/AmarnathCKR/continuity-os/services/internal/platform/testdb"
	"github.com/jackc/pgx/v5"
)

// writeFixture is a credential that has been read once, as the gateway does before validation.
type writeFixture struct {
	db         testdb.DB
	scope      testdb.Scope
	store      *Store
	tokenHash  string
	credential credential.Credential
}

func newWriteFixture(t *testing.T) writeFixture {
	t.Helper()
	db := testdb.Get(t)
	w := writeFixture{db: db, scope: db.CreateScope(t), store: open(t, db.IngestURL), tokenHash: testdb.Random(32)}
	db.CreateCredential(t, w.scope, w.tokenHash, testdb.CredentialOptions{})
	found, err := w.store.FindCredential(ctx(t), w.tokenHash)
	if err != nil || found == nil || found.Refusal() != "" {
		t.Fatalf("the first read: %+v, %v", found, err)
	}
	w.credential = *found
	return w
}

func (w writeFixture) loadScope(t *testing.T) Scope {
	t.Helper()
	scope, err := w.store.LoadScope(ctx(t), w.credential)
	if err != nil {
		t.Fatal(err)
	}
	return scope
}

func (w writeFixture) batch(scope Scope, events ...EventRow) Batch {
	return Batch{TokenHash: w.tokenHash, Credential: w.credential, Scope: scope, ReceivedAt: time.Now(), Events: events}
}

func eventRow(id, serviceID string) EventRow {
	return EventRow{
		ServiceID: serviceID, EventID: id, Source: "/checkout", Type: "order.created", EventTime: time.Now(),
		CorrelationID: "c-1", ContentHash: strings.Repeat("a", 64), Attributes: []byte(`{}`), Data: []byte(`{}`),
	}
}

// requireStored checks which events the organization has stored, and that each is queued once.
func (w writeFixture) requireStored(t *testing.T, want ...string) {
	t.Helper()
	var stored, queued []string
	w.db.QueryRow(t, `
SELECT (SELECT coalesce(array_agg(event_id ORDER BY event_id), '{}')
        FROM continuityos.event_inbox WHERE tenant_id = $1),
  (SELECT coalesce(array_agg(i.event_id ORDER BY i.event_id), '{}')
   FROM continuityos.event_outbox AS o JOIN continuityos.event_inbox AS i ON i.id = o.record_id
   WHERE o.tenant_id = $1)`, []any{&stored, &queued}, w.scope.TenantID)
	if !slices.Equal(stored, want) || !slices.Equal(queued, want) {
		t.Errorf("stored %q and queued %q, want %q", stored, queued, want)
	}
}

func TestAServiceUnlinkedBeforeTheWriteRejectsOnlyItsEvents(t *testing.T) {
	w := newWriteFixture(t)
	var unlinked string
	w.db.QueryRow(t, `
WITH s AS (
  INSERT INTO continuityos.services (tenant_id, system_id, name) VALUES ($1, $2, 'shipping') RETURNING id
), l AS (
  INSERT INTO continuityos.service_environments (tenant_id, system_id, service_id, environment_id)
  SELECT $1, $2, id, $3 FROM s
)
SELECT id::text FROM s`, []any{&unlinked}, w.scope.TenantID, w.scope.SystemID, w.scope.EnvironmentID)
	scope := w.loadScope(t)
	if len(scope.LinkedServiceIDs) != 2 || !slices.Contains(scope.LinkedServiceIDs, unlinked) ||
		!slices.Contains(scope.LinkedServiceIDs, w.scope.ServiceID) {
		t.Fatalf("linked services %q, want both", scope.LinkedServiceIDs)
	}
	w.db.Exec(t, `DELETE FROM continuityos.service_environments WHERE tenant_id = $1 AND service_id = $2`,
		w.scope.TenantID, unlinked)

	stored, err := w.store.Write(ctx(t), w.batch(scope,
		eventRow("a-unlinked", unlinked), eventRow("b-linked", w.scope.ServiceID),
		eventRow("c-unlinked", unlinked), eventRow("d-none", "")))
	if err != nil {
		t.Fatal(err)
	}
	var statuses []StoredStatus
	for _, s := range stored {
		statuses = append(statuses, s.Status)
		if (s.RecordID != "") != (s.Status == Accepted) {
			t.Errorf("status %d has record ID %q", s.Status, s.RecordID)
		}
	}
	if want := []StoredStatus{UnknownService, Accepted, UnknownService, Accepted}; !slices.Equal(statuses, want) {
		t.Fatalf("statuses %v, want %v", statuses, want)
	}
	w.requireStored(t, "b-linked", "d-none")
}

func TestACredentialRefusedBeforeTheWriteStoresNothing(t *testing.T) {
	for _, c := range []struct{ name, change, refusal string }{
		{"revoked", `UPDATE continuityos.agent_credentials SET revoked_at = now(), revoked_by = created_by WHERE id = $1`,
			"credential_revoked"},
		{"expired", `UPDATE continuityos.agent_credentials SET expires_at = now() WHERE id = $1`,
			"credential_expired"},
	} {
		t.Run(c.name, func(t *testing.T) {
			w := newWriteFixture(t)
			scope := w.loadScope(t)
			w.db.Exec(t, c.change, w.credential.ID)
			stored, err := w.store.Write(ctx(t), w.batch(scope, eventRow("e-1", "")))
			var refused *CredentialRefusedError
			if !errors.As(err, &refused) || refused.Refusal != c.refusal || stored != nil {
				t.Fatalf("got %+v, %v; want a CredentialRefusedError for %s", stored, err, c.refusal)
			}
			// It is a 401, never a 503 that tells the producer to retry.
			if errors.Is(err, postgres.ErrUnavailable) {
				t.Error("the refusal is also marked unavailable")
			}
			w.requireStored(t)
		})
	}
}

func TestAScopeArchivedBeforeTheWriteStoresNothing(t *testing.T) {
	for _, table := range []string{"projects", "systems", "environments"} {
		t.Run(table, func(t *testing.T) {
			w := newWriteFixture(t)
			scope := w.loadScope(t)
			w.db.Exec(t, `UPDATE continuityos.`+table+` SET status = 'archived' WHERE tenant_id = $1`, w.scope.TenantID)
			stored, err := w.store.Write(ctx(t), w.batch(scope, eventRow("e-1", "")))
			if !errors.Is(err, ErrScopeInactive) || errors.Is(err, postgres.ErrUnavailable) || stored != nil {
				t.Fatalf("got %+v, %v; want ErrScopeInactive", stored, err)
			}
			w.requireStored(t)
			// The next request finds it at its first read.
			if _, err := w.store.LoadScope(ctx(t), w.credential); !errors.Is(err, ErrScopeInactive) {
				t.Fatalf("LoadScope: %v, want ErrScopeInactive", err)
			}
		})
	}
}

// A setting left on a pooled connection would give the next request this organization's rows, or let it
// find this credential. The timeouts would cut the next request short.
func TestWriteLeavesNoSettingsOnThePooledConnection(t *testing.T) {
	w := newWriteFixture(t)
	// One connection, so what is checked is the connection Write used.
	store, err := Open(w.db.IngestURL, 1)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(store.Close)
	w.store = store

	type session struct {
		pid                                                 int
		tenant, tokenHash, statement, lock, idleTransaction string
	}
	read := func() session {
		t.Helper()
		var s session
		err := store.pool.QueryRow(ctx(t), `
SELECT pg_backend_pid(), coalesce(current_setting('app.tenant_id', true), ''),
  coalesce(current_setting('app.agent_token_hash', true), ''), current_setting('statement_timeout'),
  current_setting('lock_timeout'), current_setting('idle_in_transaction_session_timeout')`).
			Scan(&s.pid, &s.tenant, &s.tokenHash, &s.statement, &s.lock, &s.idleTransaction)
		if err != nil {
			t.Fatal(err)
		}
		return s
	}
	before := read()
	if before.tenant != "" || before.tokenHash != "" {
		t.Fatal("the new connection already has a tenant or token hash")
	}
	check := func(after string) {
		t.Helper()
		if got := read(); got != before {
			t.Errorf("after %s the connection has %+v, want %+v", after, got, before)
		}
	}

	scope := w.loadScope(t)
	check("LoadScope")
	if _, err := store.Write(ctx(t), w.batch(scope, eventRow("e-1", ""))); err != nil {
		t.Fatal(err)
	}
	check("a committed write")
	w.db.Exec(t, `UPDATE continuityos.environments SET status = 'archived' WHERE id = $1`, w.scope.EnvironmentID)
	// Refused after the tenant is set, so the rollback has something to undo.
	if _, err := store.Write(ctx(t), w.batch(scope, eventRow("e-2", ""))); !errors.Is(err, ErrScopeInactive) {
		t.Fatalf("got %v, want ErrScopeInactive", err)
	}
	check("a refused write")
}

func TestAnEndedContextIsUnavailableAndStoresNothing(t *testing.T) {
	canceled, cancel := context.WithCancel(context.Background())
	cancel()
	expired, cancelExpired := context.WithDeadline(context.Background(), time.Now().Add(-time.Second))
	defer cancelExpired()
	for name, ended := range map[string]context.Context{"canceled": canceled, "past its deadline": expired} {
		t.Run(name, func(t *testing.T) {
			w := newWriteFixture(t)
			scope := w.loadScope(t)
			if stored, err := w.store.Write(ended, w.batch(scope, eventRow("e-1", ""))); !errors.Is(err, postgres.ErrUnavailable) || stored != nil {
				t.Errorf("Write: %+v, %v; want ErrUnavailable", stored, err)
			}
			if _, err := w.store.LoadScope(ended, w.credential); !errors.Is(err, postgres.ErrUnavailable) {
				t.Errorf("LoadScope: %v, want ErrUnavailable", err)
			}
			w.requireStored(t)
		})
	}
}

// The context ends while the transaction is open and waiting for the credential's lock, which a
// revocation holds.
func TestAContextThatEndsDuringTheWriteStoresNothing(t *testing.T) {
	w := newWriteFixture(t)
	scope := w.loadScope(t)
	revocation, err := pgx.Connect(ctx(t), w.db.AdminURL)
	if err != nil {
		t.Fatal(err)
	}
	defer revocation.Close(context.Background())
	const lock = `SELECT pg_advisory_lock($1, continuityos.agent_credential_lock_key($2::uuid))`
	if _, err := revocation.Exec(ctx(t), lock, credentialLockClass, w.credential.ID); err != nil {
		t.Fatal(err)
	}

	writing, cancel := context.WithCancel(ctx(t))
	defer cancel()
	result := make(chan error, 1)
	go func() {
		_, err := w.store.Write(writing, w.batch(scope, eventRow("e-1", "")))
		result <- err
	}()
	// Ended only once the write is known to be waiting, so it is always the open transaction that ends.
	ticker := time.NewTicker(10 * time.Millisecond)
	defer ticker.Stop()
	for deadline := ctx(t); ; {
		var waiting bool
		if err := revocation.QueryRow(deadline, `
SELECT EXISTS (
  SELECT FROM pg_locks WHERE locktype = 'advisory' AND NOT granted AND mode = 'ShareLock'
    AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
    AND classid = $1::int::oid
    AND objid::bigint = continuityos.agent_credential_lock_key($2::uuid)::bigint & 4294967295)`,
			credentialLockClass, w.credential.ID).Scan(&waiting); err != nil {
			t.Fatal(err)
		}
		if waiting {
			break
		}
		select {
		case err := <-result:
			t.Fatalf("Write did not wait for the credential's lock: %v", err)
		case <-ticker.C:
		}
	}
	cancel()
	if err := <-result; !errors.Is(err, postgres.ErrUnavailable) {
		t.Fatalf("got %v, want ErrUnavailable", err)
	}
	w.requireStored(t)

	// Nothing is left behind: once the lock is free, the producer's retry is a new event.
	if _, err := revocation.Exec(ctx(t), `SELECT pg_advisory_unlock_all()`); err != nil {
		t.Fatal(err)
	}
	stored, err := w.store.Write(ctx(t), w.batch(scope, eventRow("e-1", "")))
	if err != nil || len(stored) != 1 || stored[0].Status != Accepted {
		t.Fatalf("the retry: %+v, %v", stored, err)
	}
	w.requireStored(t, "e-1")
}
