package database

import (
	"strings"
	"testing"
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
