//go:build integration

// Package testdb gives integration tests the database that `make test-integration` creates: migrated
// by the control API, used by this test run only, and dropped afterwards.
package testdb

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"net/url"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
)

// DB holds the test database's URLs.
type DB struct {
	// The superuser, for fixtures and test roles only.
	AdminURL  string
	IngestURL string
	RelayURL  string
	WorkerURL string
	// The control API's role, for running its own code through
	// services/control-api/integration/revoke-agent-credential.ts.
	AppURL string
}

// Get reads the URLs. Tests fail, rather than skip, without them.
func Get(t testing.TB) DB {
	t.Helper()
	db := DB{
		AdminURL:  os.Getenv("TEST_ADMIN_DATABASE_URL"),
		IngestURL: os.Getenv("TEST_INGEST_DATABASE_URL"),
		RelayURL:  os.Getenv("TEST_RELAY_DATABASE_URL"),
		WorkerURL: os.Getenv("TEST_WORKER_DATABASE_URL"),
		AppURL:    os.Getenv("TEST_APP_DATABASE_URL"),
	}
	if db.AdminURL == "" || db.IngestURL == "" || db.RelayURL == "" || db.WorkerURL == "" || db.AppURL == "" {
		t.Fatal("no test database: run `make test-integration`")
	}
	return db
}

// Exec runs SQL as the superuser.
func (db DB) Exec(t testing.TB, sql string, args ...any) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	conn, err := pgx.Connect(ctx, db.AdminURL)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close(ctx)
	if _, err := conn.Exec(ctx, sql, args...); err != nil {
		t.Fatalf("%s: %v", sql, err)
	}
}

// QueryRow runs a query as the superuser and scans its one row.
func (db DB) QueryRow(t testing.TB, sql string, dest []any, args ...any) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	conn, err := pgx.Connect(ctx, db.AdminURL)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close(ctx)
	if err := conn.QueryRow(ctx, sql, args...).Scan(dest...); err != nil {
		t.Fatalf("%s: %v", sql, err)
	}
}

// Name returns the test database's name.
func (db DB) Name(t testing.TB) string {
	t.Helper()
	parsed, err := url.Parse(db.AdminURL)
	if err != nil {
		t.Fatal(err)
	}
	return parsed.Path[1:]
}

// WithOptions returns rawURL with PostgreSQL startup options, such as "-c name=value".
func WithOptions(t testing.TB, rawURL, options string) string {
	t.Helper()
	parsed, err := url.Parse(rawURL)
	if err != nil {
		t.Fatal(err)
	}
	// pgx reads "+" literally, so spaces are written as %20.
	escaped := strings.ReplaceAll(url.QueryEscape(options), "+", "%20")
	if parsed.RawQuery != "" {
		parsed.RawQuery += "&"
	}
	parsed.RawQuery += "options=" + escaped
	return parsed.String()
}

// CreateRole creates a login role with the given attributes, allowed to connect to the test database
// and use the schema, and returns a URL that logs in as it. It is dropped when the test ends.
func (db DB) CreateRole(t testing.TB, attributes string) string {
	t.Helper()
	name := "test_gateway_" + Random(4)
	password := Random(12)
	db.Exec(t, "CREATE ROLE "+name+" LOGIN PASSWORD '"+password+"' "+attributes)
	t.Cleanup(func() { db.Exec(t, "DROP OWNED BY "+name+"; DROP ROLE "+name) })
	db.Exec(t, "GRANT CONNECT ON DATABASE "+db.Name(t)+" TO "+name+"; GRANT USAGE ON SCHEMA continuityos TO "+name)
	parsed, err := url.Parse(db.IngestURL)
	if err != nil {
		t.Fatal(err)
	}
	parsed.User = url.UserPassword(name, password)
	return parsed.String()
}

// Random returns n random bytes as hex.
func Random(n int) string {
	b := make([]byte, n)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}

// Scope is an organization with one project, system and environment, and an owner.
type Scope struct {
	TenantID, UserID, ProjectID, SystemID, EnvironmentID, ServiceID string
}

// CreateScope inserts a new organization and its registry, as the superuser.
func (db DB) CreateScope(t testing.TB) Scope {
	t.Helper()
	var s Scope
	db.QueryRow(t, `
WITH org AS (
  INSERT INTO continuityos.organizations (name, slug) VALUES ('Gateway test', 'gw-' || $1) RETURNING id
), u AS (
  INSERT INTO continuityos.users (oidc_issuer, oidc_subject) VALUES ('http://test', 'gw-' || $1) RETURNING id
), m AS (
  INSERT INTO continuityos.memberships (tenant_id, user_id, role)
  SELECT org.id, u.id, 'owner' FROM org, u RETURNING tenant_id, user_id
), p AS (
  INSERT INTO continuityos.projects (tenant_id, name, slug) SELECT id, 'Shop', 'shop' FROM org RETURNING id
), sys AS (
  INSERT INTO continuityos.systems (tenant_id, project_id, name, slug)
  SELECT org.id, p.id, 'Checkout', 'checkout' FROM org, p RETURNING id
), env AS (
  INSERT INTO continuityos.environments (tenant_id, system_id, name, kind)
  SELECT org.id, sys.id, 'sandbox', 'sandbox' FROM org, sys RETURNING id
), svc AS (
  INSERT INTO continuityos.services (tenant_id, system_id, name)
  SELECT org.id, sys.id, 'payments' FROM org, sys RETURNING id
), link AS (
  INSERT INTO continuityos.service_environments (tenant_id, system_id, service_id, environment_id)
  SELECT org.id, sys.id, svc.id, env.id FROM org, sys, svc, env
)
SELECT org.id::text, m.user_id::text, p.id::text, sys.id::text, env.id::text, svc.id::text
FROM org, m, p, sys, env, svc`,
		[]any{&s.TenantID, &s.UserID, &s.ProjectID, &s.SystemID, &s.EnvironmentID, &s.ServiceID},
		Random(6))
	return s
}

// CredentialOptions changes the credential CreateCredential inserts.
type CredentialOptions struct {
	Revoked    bool
	Expired    bool
	ForService bool
}

// CreateCredential stores a credential for tokenHash in the scope's environment and returns its ID.
func (db DB) CreateCredential(t testing.TB, s Scope, tokenHash string, o CredentialOptions) string {
	t.Helper()
	var service *string
	if o.ForService {
		service = &s.ServiceID
	}
	var id string
	db.QueryRow(t, `
INSERT INTO continuityos.agent_credentials
  (tenant_id, environment_id, service_id, name, token_hash, created_by, created_at, expires_at,
   revoked_at, revoked_by)
VALUES ($1, $2, $3, 'test', $4, $5,
  CASE WHEN $6 THEN now() - interval '2 days' ELSE now() END,
  CASE WHEN $6 THEN now() - interval '1 day' ELSE now() + interval '90 days' END,
  CASE WHEN $7 THEN now() END, CASE WHEN $7 THEN $5::uuid END)
RETURNING id::text`,
		[]any{&id}, s.TenantID, s.EnvironmentID, service, tokenHash, s.UserID, o.Expired, o.Revoked)
	return id
}
