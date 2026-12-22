// Package postgres holds what every Go program needs to use PostgreSQL safely: the check that a session's role may
// run the program (ADR-0008, section 5), and errors that can be logged, because they never quote a value.
package postgres

import (
	"context"
	"errors"
	"fmt"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
)

// ErrUnavailable marks a failure to reach or use the database.
var ErrUnavailable = errors.New("database unavailable")

// UnsafeSessionError lists why a session must not run a program.
type UnsafeSessionError struct {
	Problems []string
}

func (e *UnsafeSessionError) Error() string {
	return "the database session must not run this program: " + strings.Join(e.Problems, "; ")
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

// Unavailable marks err as a database failure. A session refused by CheckRole stays in the chain, so
// callers can tell why a new connection was refused.
func Unavailable(action string, err error) error {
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
