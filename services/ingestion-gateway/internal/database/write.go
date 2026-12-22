package database

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strconv"
	"time"

	"github.com/AmarnathCKR/continuity-os/services/ingestion-gateway/internal/credential"
	"github.com/AmarnathCKR/continuity-os/services/internal/platform/postgres"
	"github.com/jackc/pgx/v5"
)

// credentialLockClass is the advisory lock class for agent credentials. Class 1 is the relay's
// leadership (ADR-0008, section 2).
const credentialLockClass = 2

// ErrScopeInactive means the credential's environment, system or project is not active, or no longer
// exists. Callers answer 403 SCOPE_INACTIVE.
var ErrScopeInactive = errors.New("the credential's scope is not active")

// CredentialRefusedError means the credential, read again under its lock, can no longer be used: it was
// revoked or expired after the request's first lookup. Callers answer 401.
type CredentialRefusedError struct {
	// Why, for the log: as credential.Credential.Refusal, or "credential_changed".
	Refusal string
}

func (e *CredentialRefusedError) Error() string { return "credential refused: " + e.Refusal }

// Scope is what ingestion needs of a credential's registry.
type Scope struct {
	ProjectID, SystemID string
	// Services linked to the credential's environment.
	LinkedServiceIDs []string
}

// setTenant scopes the rest of the transaction to one organization and clears the token hash, so the
// by_agent_token_hash policy no longer applies.
const setTenant = `SELECT set_config('app.tenant_id', $1, true), set_config('app.agent_token_hash', '', true)`

// scopeQuery reads the credential's project and system, whether all three are active, and the services
// linked to its environment. Row-level security limits it to the tenant set.
const scopeQuery = `
SELECT p.id::text, s.id::text, e.status = 'active' AND s.status = 'active' AND p.status = 'active',
  coalesce((
    SELECT array_agg(l.service_id::text ORDER BY l.service_id)
    FROM continuityos.service_environments AS l
    WHERE l.tenant_id = e.tenant_id AND l.environment_id = e.id
  ), '{}')
FROM continuityos.environments AS e
JOIN continuityos.systems AS s ON s.tenant_id = e.tenant_id AND s.id = e.system_id
JOIN continuityos.projects AS p ON p.tenant_id = s.tenant_id AND p.id = s.project_id
WHERE e.tenant_id = $1 AND e.id = $2`

func readScope(ctx context.Context, tx pgx.Tx, c credential.Credential) (Scope, error) {
	if _, err := tx.Exec(ctx, setTenant, c.TenantID); err != nil {
		return Scope{}, err
	}
	var (
		scope  Scope
		active bool
	)
	err := tx.QueryRow(ctx, scopeQuery, c.TenantID, c.EnvironmentID).
		Scan(&scope.ProjectID, &scope.SystemID, &active, &scope.LinkedServiceIDs)
	if errors.Is(err, pgx.ErrNoRows) || err == nil && !active {
		return Scope{}, ErrScopeInactive
	}
	return scope, err
}

// LoadScope reads the credential's scope, so events can be validated before the write transaction
// opens. It returns ErrScopeInactive if the scope is not active.
func (s *Store) LoadScope(ctx context.Context, c credential.Credential) (Scope, error) {
	var scope Scope
	err := pgx.BeginTxFunc(ctx, s.pool, pgx.TxOptions{AccessMode: pgx.ReadOnly}, func(tx pgx.Tx) error {
		var err error
		scope, err = readScope(ctx, tx, c)
		return err
	})
	if errors.Is(err, ErrScopeInactive) {
		return Scope{}, err
	}
	if err != nil {
		return Scope{}, postgres.Unavailable("reading the scope", err)
	}
	return scope, nil
}

// EventRow is one valid event to store.
type EventRow struct {
	// Empty for none, stored as NULL.
	ServiceID        string
	EventID, Source  string
	Type             string
	EventTime        time.Time
	ClockSkew        bool
	CorrelationID    string
	CausationID      string
	Traceparent      string
	Sequence         string
	ContentHash      string
	Attributes, Data []byte
}

// Batch is one request's valid events and what they were checked against.
type Batch struct {
	TokenHash  string
	Credential credential.Credential
	// The scope the events were validated against.
	Scope      Scope
	ReceivedAt time.Time
	Events     []EventRow
}

// StoredStatus is what happened to one event in the write transaction.
type StoredStatus uint8

// Outcomes of the write transaction.
const (
	// A new row.
	Accepted StoredStatus = iota + 1
	// The identity was stored already with the same content hash.
	Duplicate
	// The identity was stored already with a different content hash.
	Conflict
	// The event's service is no longer linked to the environment.
	UnknownService
)

// Stored is one event's outcome, in the order of Batch.Events.
type Stored struct {
	Status StoredStatus
	// For Accepted and Duplicate.
	RecordID string
}

// Write runs the write transaction of ADR-0008, section 2:
//   - take the credential's advisory lock shared, then read the credential again by hash;
//   - set the tenant from the credential, check that its scope is active and the events' services;
//   - insert the events with ON CONFLICT DO NOTHING, read the stored hash of any that conflicted;
//   - queue the new ones in the outbox, and commit.
//
// A revocation in the control API takes the same lock exclusively, so it waits for batches already
// writing, and later batches wait for it and then find the credential revoked.
//
// It returns a *CredentialRefusedError, ErrScopeInactive, or an error wrapping postgres.ErrUnavailable.
func (s *Store) Write(ctx context.Context, b Batch) ([]Stored, error) {
	var stored []Stored
	options := pgx.TxOptions{IsoLevel: pgx.ReadCommitted, AccessMode: pgx.ReadWrite}
	err := pgx.BeginTxFunc(ctx, s.pool, options, func(tx pgx.Tx) error {
		var err error
		stored, err = write(ctx, tx, b)
		return err
	})
	var refused *CredentialRefusedError
	switch {
	case err == nil:
		return stored, nil
	case errors.As(err, &refused), errors.Is(err, ErrScopeInactive):
		return nil, err
	default:
		return nil, postgres.Unavailable("writing events", err)
	}
}

// writeContext bounds the transaction by what is left of the request's time: each statement, each lock
// wait, and any idle moment. It also prepares the credential lookup.
const writeContext = `
SELECT set_config('app.tenant_id', '', true), set_config('app.agent_token_hash', $1, true),
  set_config('statement_timeout', $2, true), set_config('lock_timeout', $2, true),
  set_config('idle_in_transaction_session_timeout', $2, true)`

const takeCredentialLock = `SELECT pg_advisory_xact_lock_shared($1, continuityos.agent_credential_lock_key($2::uuid))`

// insertEvents inserts in a fixed order of identity, so two batches that share identities wait for each
// other rather than deadlock. The tenant, scope, credential and receipt time are the batch's.
const insertEvents = `
INSERT INTO continuityos.event_inbox (tenant_id, project_id, system_id, environment_id, service_id,
  credential_id, event_id, source, type, event_time, received_at, clock_skew, correlation_id,
  causation_id, traceparent, sequence, content_hash, envelope, data)
SELECT $1, $2, $3, $4, r.service_id, $5, r.event_id, r.source, r.type, r.event_time, $6, r.clock_skew,
  r.correlation_id, r.causation_id, r.traceparent, r.sequence, r.content_hash, r.envelope, r.data
FROM unnest($7::uuid[], $8::text[], $9::text[], $10::text[], $11::timestamptz[], $12::boolean[],
  $13::text[], $14::text[], $15::text[], $16::text[], $17::text[], $18::jsonb[], $19::jsonb[])
  AS r (service_id, event_id, source, type, event_time, clock_skew, correlation_id, causation_id,
    traceparent, sequence, content_hash, envelope, data)
ORDER BY r.service_id NULLS FIRST, r.source COLLATE "C", r.event_id COLLATE "C"
ON CONFLICT ON CONSTRAINT event_inbox_identity DO NOTHING
RETURNING id::text, coalesce(service_id::text, ''), source, event_id`

// The stored row for an identity. Two forms, so each can use the identity's unique index.
const (
	storedWithService = `
SELECT id::text, content_hash FROM continuityos.event_inbox
WHERE tenant_id = $1 AND environment_id = $2 AND service_id = $3 AND source = $4 AND event_id = $5`
	storedWithoutService = `
SELECT id::text, content_hash FROM continuityos.event_inbox
WHERE tenant_id = $1 AND environment_id = $2 AND service_id IS NULL AND source = $3 AND event_id = $4`
)

const queueEvents = `
INSERT INTO continuityos.event_outbox (record_id, tenant_id) SELECT unnest($1::uuid[]), $2`

func write(ctx context.Context, tx pgx.Tx, b Batch) ([]Stored, error) {
	c := b.Credential
	if _, err := tx.Exec(ctx, writeContext, b.TokenHash, timeoutSetting(ctx)); err != nil {
		return nil, err
	}
	if _, err := tx.Exec(ctx, takeCredentialLock, credentialLockClass, c.ID); err != nil {
		return nil, err
	}
	// Read under the lock, in a new statement, so a revocation that committed while this batch waited
	// is seen.
	var now credential.Credential
	err := tx.QueryRow(ctx, findCredential, b.TokenHash).
		Scan(&now.ID, &now.TenantID, &now.EnvironmentID, &now.ServiceID, &now.Revoked, &now.Expired, &now.CanWrite)
	switch {
	case errors.Is(err, pgx.ErrNoRows):
		return nil, &CredentialRefusedError{Refusal: "unknown_credential"}
	case err != nil:
		return nil, err
	case now.Refusal() != "":
		return nil, &CredentialRefusedError{Refusal: now.Refusal()}
	case now.ID != c.ID || now.TenantID != c.TenantID || now.EnvironmentID != c.EnvironmentID ||
		now.ServiceID != c.ServiceID:
		// Credentials never change scope, so this is not expected; the events were validated against
		// the first read.
		return nil, &CredentialRefusedError{Refusal: "credential_changed"}
	}

	scope, err := readScope(ctx, tx, c)
	if err != nil {
		return nil, err
	}
	if scope.ProjectID != b.Scope.ProjectID || scope.SystemID != b.Scope.SystemID {
		return nil, ErrScopeInactive
	}

	stored := make([]Stored, len(b.Events))
	insert := make([]int, 0, len(b.Events))
	for i, e := range b.Events {
		// A service unlinked since validation rejects its events alone.
		if e.ServiceID != "" && !slices.Contains(scope.LinkedServiceIDs, e.ServiceID) {
			stored[i].Status = UnknownService
			continue
		}
		insert = append(insert, i)
	}
	if len(insert) == 0 {
		return stored, nil
	}

	columns := newColumns(len(insert))
	type identity struct{ service, source, id string }
	position := make(map[identity]int, len(insert))
	for _, i := range insert {
		e := b.Events[i]
		columns.add(e)
		position[identity{e.ServiceID, e.Source, e.EventID}] = i
	}
	rows, err := tx.Query(ctx, insertEvents, c.TenantID, scope.ProjectID, scope.SystemID, c.EnvironmentID,
		c.ID, b.ReceivedAt, columns.serviceID, columns.eventID, columns.source, columns.eventType,
		columns.eventTime, columns.clockSkew, columns.correlationID, columns.causationID,
		columns.traceparent, columns.sequence, columns.contentHash, columns.attributes, columns.data)
	if err != nil {
		return nil, err
	}
	var recordIDs []string
	var id identity
	var recordID string
	_, err = pgx.ForEachRow(rows, []any{&recordID, &id.service, &id.source, &id.id}, func() error {
		i, found := position[id]
		if !found {
			return errors.New("an inserted row matches no event")
		}
		stored[i] = Stored{Status: Accepted, RecordID: recordID}
		recordIDs = append(recordIDs, recordID)
		return nil
	})
	if err != nil {
		return nil, err
	}

	// The rest conflicted with a stored identity. Under READ COMMITTED, ON CONFLICT waited for any
	// concurrent insert of it to commit, so each read here finds the row.
	var lookups pgx.Batch
	var conflicted []int
	for _, i := range insert {
		if stored[i].Status != 0 {
			continue
		}
		e := b.Events[i]
		conflicted = append(conflicted, i)
		if e.ServiceID == "" {
			lookups.Queue(storedWithoutService, c.TenantID, c.EnvironmentID, e.Source, e.EventID)
		} else {
			lookups.Queue(storedWithService, c.TenantID, c.EnvironmentID, e.ServiceID, e.Source, e.EventID)
		}
	}
	if len(conflicted) > 0 {
		results := tx.SendBatch(ctx, &lookups)
		for _, i := range conflicted {
			var hash string
			if err := results.QueryRow().Scan(&recordID, &hash); err != nil {
				_ = results.Close()
				return nil, fmt.Errorf("reading a stored identity: %w", err)
			}
			if hash == b.Events[i].ContentHash {
				stored[i] = Stored{Status: Duplicate, RecordID: recordID}
			} else {
				stored[i] = Stored{Status: Conflict}
			}
		}
		if err := results.Close(); err != nil {
			return nil, err
		}
	}

	if len(recordIDs) > 0 {
		if _, err := tx.Exec(ctx, queueEvents, recordIDs, c.TenantID); err != nil {
			return nil, err
		}
	}
	return stored, nil
}

// timeoutSetting is what is left of ctx's time in milliseconds, at least 1, for statement_timeout and
// its kin. Without a deadline it is 5 seconds, INGEST_REQUEST_TIMEOUT_MS's default.
func timeoutSetting(ctx context.Context) string {
	remaining := 5 * time.Second
	if deadline, ok := ctx.Deadline(); ok {
		remaining = time.Until(deadline)
	}
	return strconv.FormatInt(max(1, remaining.Milliseconds()), 10)
}

// columns holds the events as one array per column, for unnest. Absent optional values are NULL.
type columns struct {
	serviceID, causationID, traceparent, sequence []*string
	eventID, source, eventType, correlationID     []string
	contentHash                                   []string
	eventTime                                     []time.Time
	clockSkew                                     []bool
	attributes, data                              [][]byte
}

func newColumns(n int) *columns {
	return &columns{
		serviceID: make([]*string, 0, n), causationID: make([]*string, 0, n),
		traceparent: make([]*string, 0, n), sequence: make([]*string, 0, n),
		eventID: make([]string, 0, n), source: make([]string, 0, n), eventType: make([]string, 0, n),
		correlationID: make([]string, 0, n), contentHash: make([]string, 0, n),
		eventTime: make([]time.Time, 0, n), clockSkew: make([]bool, 0, n),
		attributes: make([][]byte, 0, n), data: make([][]byte, 0, n),
	}
}

func (c *columns) add(e EventRow) {
	nullable := func(value string) *string {
		if value == "" {
			return nil
		}
		return &value
	}
	c.serviceID = append(c.serviceID, nullable(e.ServiceID))
	c.causationID = append(c.causationID, nullable(e.CausationID))
	c.traceparent = append(c.traceparent, nullable(e.Traceparent))
	c.sequence = append(c.sequence, nullable(e.Sequence))
	c.eventID = append(c.eventID, e.EventID)
	c.source = append(c.source, e.Source)
	c.eventType = append(c.eventType, e.Type)
	c.correlationID = append(c.correlationID, e.CorrelationID)
	c.contentHash = append(c.contentHash, e.ContentHash)
	c.eventTime = append(c.eventTime, e.EventTime)
	c.clockSkew = append(c.clockSkew, e.ClockSkew)
	c.attributes = append(c.attributes, e.Attributes)
	c.data = append(c.data, e.Data)
}
