package postgres

import (
	"context"
	"errors"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5/pgconn"
)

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
		err := Unavailable("writing events", cause)
		if !errors.Is(err, ErrUnavailable) || Describe(err) != want {
			t.Errorf("got %q for %v, want %q", Describe(err), err, want)
		}
		if strings.Contains(err.Error(), "secret-value") {
			t.Errorf("the message repeats the original: %v", err)
		}
	}
}
