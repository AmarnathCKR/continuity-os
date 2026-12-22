// Package config reads the gateway's settings. The gateway reads only its own setting names, and
// refuses to start when another process's database credentials are in its environment
// (ADR-0008, section 5).
package config

import (
	_ "embed"
	"encoding/json"
	"fmt"
	"net"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"time"
)

// Config holds every setting the gateway reads.
type Config struct {
	AppEnv     string
	AppVersion string
	LogLevel   string

	Host        string
	Port        int
	DatabaseURL string
	DBPoolMax   int

	RequestTimeout time.Duration
	// The largest request body accepted, from Content-Length.
	MaxBatchBytes int64

	RequestsPerAddressPerMinute   int
	FailedAuthPerAddressPerMinute int
	MaxConcurrentRequests         int
}

// Settings lists, in order, the names the gateway reads. scripts/gateway.ts passes exactly these from
// .env, so the file and this list must agree; a test checks it.
//
//go:embed settings.json
var settingsJSON []byte

// Keys returns the setting names in settings.json.
func Keys() []string {
	var keys []string
	if err := json.Unmarshal(settingsJSON, &keys); err != nil {
		panic("config: settings.json is not a JSON array of strings: " + err.Error())
	}
	return keys
}

// Forbidden lists settings that must not reach the gateway: other processes' database URLs and
// passwords, the other secrets in .env, and the PG* variables pgx would read in place of anything the
// URL leaves out. Any of them means the gateway was started with more than it needs.
var Forbidden = []string{
	"DATABASE_URL", "DATABASE_MIGRATOR_URL", "RELAY_DATABASE_URL", "WORKER_DATABASE_URL",
	"POSTGRES_PASSWORD", "MIGRATOR_DB_PASSWORD", "APP_DB_PASSWORD", "RELAY_DB_PASSWORD",
	"WORKER_DB_PASSWORD", "KEYCLOAK_DB_PASSWORD", "KEYCLOAK_ADMIN_PASSWORD", "OIDC_CLIENT_SECRET",
	"SESSION_ENCRYPTION_KEY", "CURSOR_SIGNING_KEY", "DEV_USER_PASSWORD", "OBJECT_STORAGE_ACCESS_KEY",
	"OBJECT_STORAGE_SECRET_KEY", "SAMPLE_COMMERCE_AGENT_TOKEN",
	// The bootstrap's copy of the gateway's own password: the gateway reads it only inside its URL.
	"INGEST_DB_PASSWORD",
	"PGHOST", "PGPORT", "PGDATABASE", "PGUSER", "PGPASSWORD", "PGPASSFILE", "PGAPPNAME",
	"PGCONNECT_TIMEOUT", "PGSSLMODE", "PGSSLKEY", "PGSSLCERT", "PGSSLCERTMODE", "PGSSLSNI",
	"PGSSLROOTCERT", "PGSSLPASSWORD", "PGSSLNEGOTIATION", "PGTARGETSESSIONATTRS", "PGSERVICE",
	"PGSERVICEFILE", "PGTZ", "PGOPTIONS", "PGMINPROTOCOLVERSION", "PGMAXPROTOCOLVERSION",
	"PGCHANNELBINDING", "PGREQUIREAUTH",
}

// Error names the settings at fault, never their values, which may hold passwords.
type Error struct {
	Invalid   []string
	Forbidden []string
}

func (e *Error) Error() string {
	var parts []string
	if len(e.Forbidden) > 0 {
		parts = append(parts, "settings meant for other processes are in the environment: "+
			strings.Join(e.Forbidden, ", ")+". Start the gateway with `make gateway`, which passes only its own settings")
	}
	if len(e.Invalid) > 0 {
		parts = append(parts, "missing or invalid settings: "+strings.Join(e.Invalid, ", "))
	}
	return strings.Join(parts, "; ")
}

// Load reads the settings through lookup, which is os.LookupEnv outside tests.
func Load(lookup func(string) (string, bool)) (Config, error) {
	cfgErr := &Error{}
	for _, name := range Forbidden {
		if _, present := lookup(name); present {
			cfgErr.Forbidden = append(cfgErr.Forbidden, name)
		}
	}

	r := reader{lookup: lookup, err: cfgErr}
	cfg := Config{
		AppEnv:      r.oneOf("APP_ENV", "local", "test"),
		AppVersion:  r.text("APP_VERSION", 50),
		LogLevel:    r.oneOf("LOG_LEVEL", "fatal", "error", "warn", "info", "debug", "trace", "silent"),
		Host:        r.loopbackHost("INGEST_HOST"),
		Port:        r.integer("INGEST_PORT", 1, 65_535),
		DatabaseURL: r.postgresURL("INGEST_DATABASE_URL"),
		DBPoolMax:   r.integer("INGEST_DB_POOL_MAX", 1, 100),
		RequestTimeout: time.Duration(r.integer("INGEST_REQUEST_TIMEOUT_MS", 100, 120_000)) *
			time.Millisecond,
		// At most 1 MiB (ADR-0007, section 3).
		MaxBatchBytes:                 int64(r.integer("INGEST_MAX_BATCH_BYTES", 1024, 1<<20)),
		RequestsPerAddressPerMinute:   r.integer("INGEST_REQUESTS_PER_ADDRESS_PER_MINUTE", 1, 1_000_000),
		FailedAuthPerAddressPerMinute: r.integer("INGEST_FAILED_AUTH_PER_ADDRESS_PER_MINUTE", 1, 1_000_000),
		MaxConcurrentRequests:         r.integer("INGEST_MAX_CONCURRENT_REQUESTS", 1, 10_000),
	}
	if len(cfgErr.Invalid) > 0 || len(cfgErr.Forbidden) > 0 {
		return Config{}, cfgErr
	}
	return cfg, nil
}

// Address is the host and port to listen on.
func (c Config) Address() string {
	return net.JoinHostPort(c.Host, strconv.Itoa(c.Port))
}

type reader struct {
	lookup func(string) (string, bool)
	err    *Error
}

func (r reader) get(name string) (string, bool) {
	value, ok := r.lookup(name)
	if !ok || value == "" {
		r.invalid(name)
		return "", false
	}
	return value, true
}

func (r reader) invalid(name string) {
	r.err.Invalid = append(r.err.Invalid, name)
}

func (r reader) text(name string, maxLength int) string {
	value, ok := r.get(name)
	if ok && len(value) > maxLength {
		r.invalid(name)
	}
	return value
}

func (r reader) oneOf(name string, allowed ...string) string {
	value, ok := r.get(name)
	if ok && !slices.Contains(allowed, value) {
		r.invalid(name)
	}
	return value
}

func (r reader) integer(name string, minimum, maximum int) int {
	value, ok := r.get(name)
	if !ok {
		return 0
	}
	n, err := strconv.Atoi(value)
	if err != nil || n < minimum || n > maximum {
		r.invalid(name)
		return 0
	}
	return n
}

// loopbackHost accepts only loopback addresses. Agent tokens are bearer tokens and the gateway serves
// plain HTTP, so it must not listen where other machines can reach it (ADR-0008, section 2).
func (r reader) loopbackHost(name string) string {
	value, ok := r.get(name)
	if !ok {
		return ""
	}
	if value == "localhost" {
		return value
	}
	ip := net.ParseIP(value)
	if ip == nil || !ip.IsLoopback() {
		r.invalid(name)
	}
	return value
}

func (r reader) postgresURL(name string) string {
	value, ok := r.get(name)
	if !ok {
		return ""
	}
	parsed, err := url.Parse(value)
	if err != nil || (parsed.Scheme != "postgres" && parsed.Scheme != "postgresql") || parsed.Host == "" {
		r.invalid(name)
	}
	return value
}

// String describes the configuration without the database URL, which holds a password.
func (c Config) String() string {
	return fmt.Sprintf("gateway on %s, env %s", c.Address(), c.AppEnv)
}
