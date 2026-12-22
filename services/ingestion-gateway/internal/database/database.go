// Package database is the gateway's only access to PostgreSQL, as continuityos_ingest.
package database

import (
	"context"
	"errors"
	"fmt"
	"strings"

	"github.com/AmarnathCKR/continuity-os/services/ingestion-gateway/internal/credential"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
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
		var unsafe *UnsafeSessionError
		if errors.As(err, &unsafe) {
			return unsafe
		}
		return fmt.Errorf("cannot connect to PostgreSQL (%s). Is it running? See `make infra-up`: %w",
			Describe(err), ErrUnavailable)
	}
	conn.Release()
	return nil
}

// Ping checks that a checked connection can run a query.
func (s *Store) Ping(ctx context.Context) error {
	if _, err := s.pool.Exec(ctx, "SELECT 1"); err != nil {
		return unavailable("ping", err)
	}
	return nil
}

// ErrUnavailable marks a failure to reach or use the database. Callers answer 503.
var ErrUnavailable = errors.New("database unavailable")

// UnsafeSessionError lists why a session must not run the gateway.
type UnsafeSessionError struct {
	Problems []string
}

func (e *UnsafeSessionError) Error() string {
	return "the database session must not run this program: " + strings.Join(e.Problems, "; ")
}

// CheckSession refuses a session that is not continuityos_ingest, that could bypass tenant isolation, or
// that would write bound parameters, such as token hashes, to the statement log (ADR-0008, section 2).
func CheckSession(ctx context.Context, conn *pgx.Conn) error {
	zero := func(value string) bool { return value == "0" }
	return CheckRole(ctx, conn, Role,
		Setting{Name: "log_parameter_max_length", Valid: zero, Want: "0"},
		Setting{Name: "log_parameter_max_length_on_error", Valid: zero, Want: "0"})
}

// Setting is a server setting whose effective value a program depends on. `make db-bootstrap` sets it for
// the program's role; the program only reads it.
type Setting struct {
	Name string
	// Judges the value as pg_settings gives it: without a unit.
	Valid func(value string) bool
	// What Valid accepts, for the error.
	Want string
}

// sessionQuery reads who the session is, what continuityos.role_problems() finds, and the effective values
// of some settings, in the order asked.
const sessionQuery = `
SELECT current_user::text, session_user::text, continuityos.role_problems(),
  (SELECT coalesce(array_agg(coalesce(s.setting, 'not set') ORDER BY n.position), '{}')
   FROM unnest($1::text[]) WITH ORDINALITY AS n (name, position)
   LEFT JOIN pg_catalog.pg_settings AS s ON s.name = n.name)`

// CheckRole refuses a session that is not logged in as role and using it, that has a property no runtime role
// may have, or that has a setting the program cannot run with.
func CheckRole(ctx context.Context, conn *pgx.Conn, role string, settings ...Setting) error {
	var (
		currentUser, sessionUser string
		problems, values         []string
	)
	names := make([]string, len(settings))
	for i, setting := range settings {
		names[i] = setting.Name
	}
	err := conn.QueryRow(ctx, sessionQuery, names).
		Scan(&currentUser, &sessionUser, &problems, &values)
	if err != nil {
		var pgErr *pgconn.PgError
		if errors.As(err, &pgErr) && (pgErr.Code == "42883" || pgErr.Code == "3F000") {
			return &UnsafeSessionError{Problems: []string{
				"continuityos.role_problems() does not exist; run `make migrate`",
			}}
		}
		return fmt.Errorf("checking the session: %s: %w", Describe(err), ErrUnavailable)
	}
	var found []string
	if currentUser != role || sessionUser != role {
		found = append(found, fmt.Sprintf("logged in as %s, using %s; both must be %s",
			sessionUser, currentUser, role))
	}
	found = append(found, problems...)
	for i, setting := range settings {
		if !setting.Valid(values[i]) {
			found = append(found, fmt.Sprintf("%s is %s, not %s; run `make db-bootstrap`",
				setting.Name, values[i], setting.Want))
		}
	}
	if len(found) > 0 {
		return &UnsafeSessionError{Problems: found}
	}
	return nil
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
		return nil, unavailable("finding a credential", err)
	}
	return &c, nil
}

// unavailable marks err as a database failure. A session refused by CheckSession stays in the chain, so
// callers can tell why a new connection was refused.
func unavailable(action string, err error) error {
	var unsafe *UnsafeSessionError
	if errors.As(err, &unsafe) {
		return fmt.Errorf("%s: %w: %w", action, unsafe, ErrUnavailable)
	}
	return &unavailableError{action: action, description: Describe(err)}
}

// unavailableError wraps ErrUnavailable with the original error's safe description, which Describe returns.
// The original error is not kept, because its message can quote values.
type unavailableError struct {
	action, description string
}

func (e *unavailableError) Error() string {
	return e.action + ": " + e.description + ": " + ErrUnavailable.Error()
}

func (e *unavailableError) Unwrap() error { return ErrUnavailable }

// Describe names a database error safely, for logs: "unsafe session", an SQLSTATE, or a kind.
// Messages are never used, because they can quote values, and connection errors name the user and host.
func Describe(err error) string {
	var (
		unsafe    *UnsafeSessionError
		described *unavailableError
		pgErr     *pgconn.PgError
	)
	switch {
	case errors.As(err, &described):
		return described.description
	case errors.As(err, &unsafe):
		return "unsafe session"
	case errors.As(err, &pgErr):
		return "SQLSTATE " + pgErr.Code
	case errors.Is(err, context.DeadlineExceeded):
		return "timed out"
	case errors.Is(err, context.Canceled):
		return "canceled"
	default:
		return "no connection"
	}
}
