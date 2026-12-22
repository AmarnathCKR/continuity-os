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
)

func ctx(t *testing.T) context.Context {
	c, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	t.Cleanup(cancel)
	return c
}

func open(t *testing.T, url string) *Store {
	t.Helper()
	store, err := Open(url, 2)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(store.Close)
	return store
}

func TestTheIngestRolePassesTheStartupChecks(t *testing.T) {
	db := testdb.Get(t)
	if err := open(t, db.IngestURL).CheckStartup(ctx(t)); err != nil {
		t.Fatal(err)
	}
}

// The gateway calls continuityos.role_problems() and reads both logging settings at startup, and
// refuses any session that fails (ADR-0008, sections 2 and 5).
func TestTheStartupChecksRefuseUnsafeSessions(t *testing.T) {
	db := testdb.Get(t)
	loggedInAs := func(role string) string { return "logged in as " + role }
	cases := []struct {
		name string
		url  func(t *testing.T) string
		want []string
	}{
		{"another runtime role", func(*testing.T) string { return db.WorkerURL },
			[]string{loggedInAs("continuityos_worker")}},
		{"the superuser", func(*testing.T) string { return db.AdminURL },
			[]string{"superuser", "can bypass row-level security", "can create roles"}},
		{"a role that bypasses row-level security", func(t *testing.T) string { return db.CreateRole(t, "BYPASSRLS") },
			[]string{"can bypass row-level security"}},
		{"a member of the migration role", func(t *testing.T) string { return db.CreateRole(t, "NOINHERIT IN ROLE continuityos_migrator") },
			[]string{"can use role continuityos_migrator", "is the migration role"}},
		{"a member of the ingest role", func(t *testing.T) string { return db.CreateRole(t, "IN ROLE continuityos_ingest") },
			[]string{"can use role continuityos_ingest"}},
		// Logged in as one role and switched to the ingest role at connection time.
		{"another login switched to the ingest role", func(t *testing.T) string {
			return testdb.WithOptions(t, db.CreateRole(t, "IN ROLE continuityos_ingest"), "-c role=continuityos_ingest")
		}, []string{"logged in as test_gateway_"}},
		// A role without the bootstrap's settings keeps the server's default, -1: whole parameters.
		{"a role whose statement logs keep parameters", func(t *testing.T) string { return db.CreateRole(t, "") },
			[]string{"log_parameter_max_length is -1, not 0"}},
		// Any session can set the error variant, and the URL is one way to.
		{"the ingest role, logging parameters on error", func(t *testing.T) string {
			return testdb.WithOptions(t, db.IngestURL, "-c log_parameter_max_length_on_error=-1")
		}, []string{"log_parameter_max_length_on_error is -1, not 0"}},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			err := open(t, c.url(t)).CheckStartup(ctx(t))
			var unsafe *postgres.UnsafeSessionError
			if !errors.As(err, &unsafe) {
				t.Fatalf("got %v, want an UnsafeSessionError", err)
			}
			for _, want := range c.want {
				if !slices.ContainsFunc(unsafe.Problems, func(p string) bool { return strings.HasPrefix(p, want) }) {
					t.Errorf("problems %q do not include %q", unsafe.Problems, want)
				}
			}
		})
	}
}

// Only a superuser can change log_parameter_max_length, so a URL that tries is refused by PostgreSQL.
func TestAURLCannotTurnParameterLoggingBackOn(t *testing.T) {
	db := testdb.Get(t)
	err := open(t, testdb.WithOptions(t, db.IngestURL, "-c log_parameter_max_length=-1")).CheckStartup(ctx(t))
	if err == nil {
		t.Fatal("the gateway would start")
	}
}

// Every new connection is checked, not only the first.
func TestEveryConnectionIsChecked(t *testing.T) {
	db := testdb.Get(t)
	store := open(t, testdb.WithOptions(t, db.IngestURL, "-c log_parameter_max_length_on_error=-1"))
	_, err := store.FindCredential(ctx(t), credential.Hash(credential.Prefix+strings.Repeat("a", 43)))
	var unsafe *postgres.UnsafeSessionError
	if !errors.As(err, &unsafe) || !errors.Is(err, postgres.ErrUnavailable) || postgres.Describe(err) != "unsafe session" {
		t.Fatalf("got %v, want the session check's refusal", err)
	}
}

func TestFindCredential(t *testing.T) {
	db := testdb.Get(t)
	scope := db.CreateScope(t)
	other := db.CreateScope(t)
	token := func() string { return credential.Prefix + testdb.Random(21)[:42] + "A" }
	valid, revoked, expired, service, foreign := token(), token(), token(), token(), token()
	ids := map[string]string{
		valid:   db.CreateCredential(t, scope, credential.Hash(valid), testdb.CredentialOptions{}),
		revoked: db.CreateCredential(t, scope, credential.Hash(revoked), testdb.CredentialOptions{Revoked: true}),
		expired: db.CreateCredential(t, scope, credential.Hash(expired), testdb.CredentialOptions{Expired: true}),
		service: db.CreateCredential(t, scope, credential.Hash(service), testdb.CredentialOptions{ForService: true}),
		foreign: db.CreateCredential(t, other, credential.Hash(foreign), testdb.CredentialOptions{}),
	}
	// A tenant left in the session, here from the URL, must not hide the credential: the lookup clears
	// it for its own transaction.
	stores := map[string]*Store{
		"plain":             open(t, db.IngestURL),
		"tenant in the URL": open(t, testdb.WithOptions(t, db.IngestURL, "-c app.tenant_id="+other.TenantID)),
	}
	for name, store := range stores {
		t.Run(name, func(t *testing.T) {
			want := map[string]credential.Credential{
				valid:   {ID: ids[valid], TenantID: scope.TenantID, EnvironmentID: scope.EnvironmentID, CanWrite: true},
				revoked: {ID: ids[revoked], TenantID: scope.TenantID, EnvironmentID: scope.EnvironmentID, CanWrite: true, Revoked: true},
				expired: {ID: ids[expired], TenantID: scope.TenantID, EnvironmentID: scope.EnvironmentID, CanWrite: true, Expired: true},
				service: {ID: ids[service], TenantID: scope.TenantID, EnvironmentID: scope.EnvironmentID, ServiceID: scope.ServiceID, CanWrite: true},
				foreign: {ID: ids[foreign], TenantID: other.TenantID, EnvironmentID: other.EnvironmentID, CanWrite: true},
			}
			for tok, expected := range want {
				got, err := store.FindCredential(ctx(t), credential.Hash(tok))
				if err != nil {
					t.Fatal(err)
				}
				if got == nil || *got != expected {
					t.Errorf("got %+v\nwant %+v", got, expected)
				}
			}
			got, err := store.FindCredential(ctx(t), credential.Hash(token()))
			if err != nil || got != nil {
				t.Fatalf("unknown token: %+v, %v", got, err)
			}
		})
	}
}

func TestAnUnreachableDatabaseIsUnavailable(t *testing.T) {
	store := open(t, "postgresql://continuityos_ingest:x@127.0.0.1:1/continuityos?connect_timeout=2")
	if err := store.CheckStartup(ctx(t)); !errors.Is(err, postgres.ErrUnavailable) {
		t.Fatalf("startup: %v", err)
	}
	if _, err := store.FindCredential(ctx(t), strings.Repeat("0", 64)); !errors.Is(err, postgres.ErrUnavailable) {
		t.Fatalf("lookup: %v", err)
	}
	if err := store.Ping(ctx(t)); !errors.Is(err, postgres.ErrUnavailable) {
		t.Fatalf("ping: %v", err)
	}
}
