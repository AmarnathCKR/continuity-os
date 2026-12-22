// Package database is the gateway's only access to PostgreSQL, as continuityos_ingest.
package database

import (
	"context"
	"errors"
	"fmt"

	"github.com/AmarnathCKR/continuity-os/services/ingestion-gateway/internal/credential"
	"github.com/AmarnathCKR/continuity-os/services/internal/platform/postgres"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

// Role is the only role the gateway may run as (ADR-0008, section 5).
const Role = "continuityos_ingest"

// Store holds the gateway's connection pool. Every connection is checked before first use.
type Store struct {
	pool *pgxpool.Pool
}

// Open creates the pool without connecting. Call CheckStartup to connect and check the role.
func Open(databaseURL string, maxConns int) (*Store, error) {
	poolConfig, err := pgxpool.ParseConfig(databaseURL)
	if err != nil {
		// pgx's message can quote the URL, which holds a password.
		return nil, errors.New("INGEST_DATABASE_URL cannot be parsed")
	}
	// The simple protocol writes parameters into the query text, which would put token hashes into
	// pg_stat_activity and statement logs (ADR-0008, section 2). Every other mode binds them.
	if poolConfig.ConnConfig.DefaultQueryExecMode == pgx.QueryExecModeSimpleProtocol {
		return nil, errors.New("INGEST_DATABASE_URL must not set default_query_exec_mode=simple_protocol, " +
			"which writes parameters into query text")
	}
	poolConfig.MaxConns = int32(maxConns)
	poolConfig.MinConns = 0
	// Every new connection is checked, so a role or setting changed while the gateway runs is refused
	// as soon as it reaches a new connection.
	poolConfig.AfterConnect = func(ctx context.Context, conn *pgx.Conn) error {
		return CheckSession(ctx, conn)
	}
	pool, err := pgxpool.NewWithConfig(context.Background(), poolConfig)
	if err != nil {
		return nil, errors.New("cannot create the database pool")
	}
	return &Store{pool: pool}, nil
}

// Close closes every connection.
func (s *Store) Close() {
	s.pool.Close()
}

// CheckStartup connects once, so the checks of CheckSession run before the gateway listens.
func (s *Store) CheckStartup(ctx context.Context) error {
	conn, err := s.pool.Acquire(ctx)
	if err != nil {
		var unsafe *postgres.UnsafeSessionError
		if errors.As(err, &unsafe) {
			return unsafe
		}
		return fmt.Errorf("cannot connect to PostgreSQL (%s). Is it running? See `make infra-up`: %w",
			postgres.Describe(err), postgres.ErrUnavailable)
	}
	conn.Release()
	return nil
}

// Ping checks that a checked connection can run a query.
func (s *Store) Ping(ctx context.Context) error {
	if _, err := s.pool.Exec(ctx, "SELECT 1"); err != nil {
		return postgres.Unavailable("ping", err)
	}
	return nil
}

// CheckSession refuses a session that is not continuityos_ingest, that could bypass tenant isolation, or
// that would write bound parameters, such as token hashes, to the statement log (ADR-0008, section 2).
func CheckSession(ctx context.Context, conn *pgx.Conn) error {
	zero := func(value string) bool { return value == "0" }
	return postgres.CheckRole(ctx, conn, Role,
		postgres.Setting{Name: "log_parameter_max_length", Valid: zero, Want: "0"},
		postgres.Setting{Name: "log_parameter_max_length_on_error", Valid: zero, Want: "0"})
}

// findCredential sets the token hash for the by_agent_token_hash policy and clears any tenant, both
// for this transaction only, then reads the credential. The hash is always a bound parameter, so it
// never appears in query text or pg_stat_activity.
const (
	setLookupContext = `SELECT set_config('app.tenant_id', '', true), set_config('app.agent_token_hash', $1, true)`
	findCredential   = `
SELECT id::text, tenant_id::text, environment_id::text, coalesce(service_id::text, ''),
  revoked_at IS NOT NULL, expires_at <= now(), 'events:write' = ANY (scopes)
FROM continuityos.agent_credentials
WHERE token_hash = $1`
)

// FindCredential looks a credential up by its token's hash, without a lock (ADR-0008, section 2). It
// returns nil when none matches.
func (s *Store) FindCredential(ctx context.Context, tokenHash string) (*credential.Credential, error) {
	var c credential.Credential
	err := pgx.BeginTxFunc(ctx, s.pool, pgx.TxOptions{AccessMode: pgx.ReadOnly}, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, setLookupContext, tokenHash); err != nil {
			return err
		}
		return tx.QueryRow(ctx, findCredential, tokenHash).
			Scan(&c.ID, &c.TenantID, &c.EnvironmentID, &c.ServiceID, &c.Revoked, &c.Expired, &c.CanWrite)
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, postgres.Unavailable("finding a credential", err)
	}
	return &c, nil
}
