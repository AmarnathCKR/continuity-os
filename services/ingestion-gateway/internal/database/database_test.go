package database

import (
	"context"
	"errors"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5/pgconn"
)

// pgx's simple protocol writes parameters into the query text, which would put token hashes into
// pg_stat_activity and statement logs.
func TestTheSimpleProtocolIsRefused(t *testing.T) {
	url := "postgresql://continuityos_ingest:x@127.0.0.1:1/continuityos?default_query_exec_mode="
	if _, err := Open(url+"simple_protocol", 1); err == nil || !strings.Contains(err.Error(), "simple_protocol") {
		t.Fatalf("got %v", err)
	}
	for _, mode := range []string{"cache_statement", "cache_describe", "describe_exec", "exec"} {
		store, err := Open(url+mode, 1)
		if err != nil {
			t.Fatalf("%s: %v", mode, err)
		}
		store.Close()
	}
}

func TestOpenDoesNotRepeatTheURL(t *testing.T) {
	_, err := Open("postgresql://u:secret-password@[::1/db", 1)
	if err == nil || strings.Contains(err.Error(), "secret-password") {
		t.Fatalf("got %v", err)
	}
}

// Callers log Describe of the wrapped error, so the description must survive the wrapping, and nothing
// else of the original may.
func TestAWrappedFailureKeepsItsSafeDescription(t *testing.T) {
	for want, cause := range map[string]error{
		"SQLSTATE 40P01": &pgconn.PgError{Code: "40P01", Message: "secret-value", Detail: "secret-value"},
		"timed out":      context.DeadlineExceeded,
		"canceled":       context.Canceled,
		"no connection":  errors.New("dial secret-value"),
		"unsafe session": &UnsafeSessionError{Problems: []string{"superuser"}},
	} {
		err := unavailable("writing events", cause)
		if !errors.Is(err, ErrUnavailable) || Describe(err) != want {
			t.Errorf("got %q for %v, want %q", Describe(err), err, want)
		}
		if strings.Contains(err.Error(), "secret-value") {
			t.Errorf("the message repeats the original: %v", err)
		}
	}
}
