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

	// Envelope limits (ADR-0006).
	MaxEventBytes           int
	MaxBatchEvents          int
	AllowedClockSkewSeconds int

	// Credential, organization and gateway limits (ADR-0008, section 3). Events and bytes per minute.
	CredentialEventsPerMinute   int
	CredentialBytesPerMinute    int
	OrganizationEventsPerMinute int
	OrganizationBytesPerMinute  int
	GatewayBytesPerMinute       int
}

// Settings lists, in order, the names the gateway reads. scripts/go-service.ts passes exactly these from
// .env, so the file and this list must agree; a test checks it.
//
//go:embed settings.json
var settingsJSON []byte

// Keys returns the setting names in settings.json.
func Keys() []string { return names(settingsJSON) }

func names(file []byte) []string {
	var keys []string
	if err := json.Unmarshal(file, &keys); err != nil {
		panic("config: a settings file is not a JSON array of strings: " + err.Error())
	}
	return keys
}

// secrets lists every credential in .env, and the PG* variables pgx would read in place of anything a URL
// leaves out. Each program may read its own database URL, and refuses to start with any of the others: it
// was started with more than it needs (ADR-0008, section 5).
var secrets = []string{
	"DATABASE_URL", "DATABASE_MIGRATOR_URL", "INGEST_DATABASE_URL", "RELAY_DATABASE_URL",
	"WORKER_DATABASE_URL", "POSTGRES_PASSWORD", "MIGRATOR_DB_PASSWORD", "APP_DB_PASSWORD",
	// The bootstrap's copies of the programs' own passwords: they read theirs only inside their URL.
	"INGEST_DB_PASSWORD", "RELAY_DB_PASSWORD", "WORKER_DB_PASSWORD",
	"KEYCLOAK_DB_PASSWORD", "KEYCLOAK_ADMIN_PASSWORD", "OIDC_CLIENT_SECRET",
	"SESSION_ENCRYPTION_KEY", "CURSOR_SIGNING_KEY", "DEV_USER_PASSWORD", "OBJECT_STORAGE_ACCESS_KEY",
	"OBJECT_STORAGE_SECRET_KEY", "SAMPLE_COMMERCE_AGENT_TOKEN",
	"PGHOST", "PGPORT", "PGDATABASE", "PGUSER", "PGPASSWORD", "PGPASSFILE", "PGAPPNAME",
	"PGCONNECT_TIMEOUT", "PGSSLMODE", "PGSSLKEY", "PGSSLCERT", "PGSSLCERTMODE", "PGSSLSNI",
	"PGSSLROOTCERT", "PGSSLPASSWORD", "PGSSLNEGOTIATION", "PGTARGETSESSIONATTRS", "PGSERVICE",
	"PGSERVICEFILE", "PGTZ", "PGOPTIONS", "PGMINPROTOCOLVERSION", "PGMAXPROTOCOLVERSION",
	"PGCHANNELBINDING", "PGREQUIREAUTH",
}

func allSecretsBut(own string) []string {
	return slices.DeleteFunc(slices.Clone(secrets), func(name string) bool { return name == own })
}

// Forbidden and RelayForbidden list the settings that must not reach each program.
var (
	Forbidden      = allSecretsBut("INGEST_DATABASE_URL")
	RelayForbidden = allSecretsBut("RELAY_DATABASE_URL")
)

// Error names the settings at fault, never their values, which may hold passwords.
type Error struct {
	// The Makefile target that starts the program.
	Command   string
	Invalid   []string
	Forbidden []string
}

func (e *Error) Error() string {
	var parts []string
	if len(e.Forbidden) > 0 {
		parts = append(parts, "settings meant for other processes are in the environment: "+
			strings.Join(e.Forbidden, ", ")+". Start it with `make "+e.Command+"`, which passes only its own settings")
	}
	if len(e.Invalid) > 0 {
		parts = append(parts, "missing or invalid settings: "+strings.Join(e.Invalid, ", "))
	}
	return strings.Join(parts, "; ")
}

// Load reads the settings through lookup, which is os.LookupEnv outside tests.
func Load(lookup func(string) (string, bool)) (Config, error) {
	r := newReader(lookup, "gateway", Forbidden)
	cfgErr := r.err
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

		MaxEventBytes:  r.integer("INGEST_MAX_EVENT_BYTES", 1024, 1<<20),
		MaxBatchEvents: r.integer("INGEST_MAX_BATCH_EVENTS", 1, 1000),
		// The future limit is 24 hours, so a larger skew would flag nothing (ADR-0006, section 6).
		AllowedClockSkewSeconds: r.integer("INGEST_ALLOWED_CLOCK_SKEW_SECONDS", 1, 86_400),

		CredentialEventsPerMinute:   r.integer("INGEST_RATE_LIMIT_PER_MINUTE", 1, maxEventsPerMinute),
		CredentialBytesPerMinute:    r.integer("INGEST_BYTES_PER_MINUTE", 1, maxBytesPerMinute),
		OrganizationEventsPerMinute: r.integer("TENANT_INGEST_RATE_PER_MINUTE", 1, maxEventsPerMinute),
		OrganizationBytesPerMinute:  r.integer("TENANT_INGEST_BYTES_PER_MINUTE", 1, maxBytesPerMinute),
		GatewayBytesPerMinute:       r.integer("INGEST_GLOBAL_BYTES_PER_MINUTE", 1, maxBytesPerMinute),
	}
	r.checkRelations(cfg)
	if len(cfgErr.Invalid) > 0 || len(cfgErr.Forbidden) > 0 {
		return Config{}, cfgErr
	}
	return cfg, nil
}

// Upper bounds on the per-minute limits: a million events, and 16 GiB.
const (
	maxEventsPerMinute = 1_000_000
	maxBytesPerMinute  = 16 << 30
)

// checkRelations refuses limits that contradict each other. An event cannot be larger than its batch,
// and a limit smaller than one full request would refuse every full request for good, so each per-minute
// limit must hold at least one. Values already found invalid are skipped.
func (r reader) checkRelations(c Config) {
	if c.MaxEventBytes > 0 && c.MaxBatchBytes > 0 && int64(c.MaxEventBytes) > c.MaxBatchBytes {
		r.invalid("INGEST_MAX_EVENT_BYTES")
	}
	for _, limit := range []struct {
		name  string
		value int
		least int64
	}{
		{"INGEST_RATE_LIMIT_PER_MINUTE", c.CredentialEventsPerMinute, int64(c.MaxBatchEvents)},
		{"TENANT_INGEST_RATE_PER_MINUTE", c.OrganizationEventsPerMinute, int64(c.MaxBatchEvents)},
		{"INGEST_BYTES_PER_MINUTE", c.CredentialBytesPerMinute, c.MaxBatchBytes},
		{"TENANT_INGEST_BYTES_PER_MINUTE", c.OrganizationBytesPerMinute, c.MaxBatchBytes},
		{"INGEST_GLOBAL_BYTES_PER_MINUTE", c.GatewayBytesPerMinute, c.MaxBatchBytes},
	} {
		if limit.value > 0 && limit.least > 0 && int64(limit.value) < limit.least {
			r.invalid(limit.name)
		}
	}
}

// Validation allocates up to about 20 times an event's size while it checks the event (ADR-0010), and
// a request keeps its body, the canonical form and the stored form of each valid event, about 4 times
// the body. These bound what requests in flight can allocate.
const (
	validationFactor = 20
	retainedFactor   = 4
)

// MemoryBudget is roughly the most that requests in flight can allocate at once: each holds about 4
// times its body, plus 20 times the event being validated. Size the process for it, or lower
// INGEST_MAX_CONCURRENT_REQUESTS.
func (c Config) MemoryBudget() int64 {
	perRequest := retainedFactor*c.MaxBatchBytes + validationFactor*int64(c.MaxEventBytes)
	return int64(c.MaxConcurrentRequests) * perRequest
}

// Address is the host and port to listen on.
func (c Config) Address() string {
	return net.JoinHostPort(c.Host, strconv.Itoa(c.Port))
}

type reader struct {
	lookup func(string) (string, bool)
	err    *Error
}

// newReader reads settings, after recording any forbidden one that is present.
func newReader(lookup func(string) (string, bool), command string, forbidden []string) reader {
	r := reader{lookup: lookup, err: &Error{Command: command}}
	for _, name := range forbidden {
		if _, present := lookup(name); present {
			r.err.Forbidden = append(r.err.Forbidden, name)
		}
	}
	return r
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
