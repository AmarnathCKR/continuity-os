// Package config holds the settings of the gateway and the relay. Each reads only its own setting names, and
// refuses to start when another process's credentials are in its environment (ADR-0008, section 5).
package config

import (
	_ "embed"
	"fmt"
	"net"
	"strconv"
	"time"

	"github.com/AmarnathCKR/continuity-os/services/internal/platform/settings"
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
func Keys() []string { return settings.Names(settingsJSON) }

// Forbidden and RelayForbidden list the settings that must not reach each program.
var (
	Forbidden      = settings.AllSecretsBut("INGEST_DATABASE_URL")
	RelayForbidden = settings.AllSecretsBut("RELAY_DATABASE_URL")
)

// Load reads the settings through lookup, which is os.LookupEnv outside tests.
func Load(lookup func(string) (string, bool)) (Config, error) {
	r := settings.NewReader(lookup, "gateway", Forbidden)
	cfg := Config{
		AppEnv:      r.OneOf("APP_ENV", "local", "test"),
		AppVersion:  r.Text("APP_VERSION", 50),
		LogLevel:    r.OneOf("LOG_LEVEL", "fatal", "error", "warn", "info", "debug", "trace", "silent"),
		Host:        r.LoopbackHost("INGEST_HOST"),
		Port:        r.Integer("INGEST_PORT", 1, 65_535),
		DatabaseURL: r.PostgresURL("INGEST_DATABASE_URL"),
		DBPoolMax:   r.Integer("INGEST_DB_POOL_MAX", 1, 100),
		RequestTimeout: time.Duration(r.Integer("INGEST_REQUEST_TIMEOUT_MS", 100, 120_000)) *
			time.Millisecond,
		// At most 1 MiB (ADR-0007, section 3).
		MaxBatchBytes:                 int64(r.Integer("INGEST_MAX_BATCH_BYTES", 1024, 1<<20)),
		RequestsPerAddressPerMinute:   r.Integer("INGEST_REQUESTS_PER_ADDRESS_PER_MINUTE", 1, 1_000_000),
		FailedAuthPerAddressPerMinute: r.Integer("INGEST_FAILED_AUTH_PER_ADDRESS_PER_MINUTE", 1, 1_000_000),
		MaxConcurrentRequests:         r.Integer("INGEST_MAX_CONCURRENT_REQUESTS", 1, 10_000),

		MaxEventBytes:  r.Integer("INGEST_MAX_EVENT_BYTES", 1024, 1<<20),
		MaxBatchEvents: r.Integer("INGEST_MAX_BATCH_EVENTS", 1, 1000),
		// The future limit is 24 hours, so a larger skew would flag nothing (ADR-0006, section 6).
		AllowedClockSkewSeconds: r.Integer("INGEST_ALLOWED_CLOCK_SKEW_SECONDS", 1, 86_400),

		CredentialEventsPerMinute:   r.Integer("INGEST_RATE_LIMIT_PER_MINUTE", 1, maxEventsPerMinute),
		CredentialBytesPerMinute:    r.Integer("INGEST_BYTES_PER_MINUTE", 1, maxBytesPerMinute),
		OrganizationEventsPerMinute: r.Integer("TENANT_INGEST_RATE_PER_MINUTE", 1, maxEventsPerMinute),
		OrganizationBytesPerMinute:  r.Integer("TENANT_INGEST_BYTES_PER_MINUTE", 1, maxBytesPerMinute),
		GatewayBytesPerMinute:       r.Integer("INGEST_GLOBAL_BYTES_PER_MINUTE", 1, maxBytesPerMinute),
	}
	checkRelations(r, cfg)
	if err := r.Err(); err != nil {
		return Config{}, err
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
func checkRelations(r settings.Reader, c Config) {
	if c.MaxEventBytes > 0 && c.MaxBatchBytes > 0 && int64(c.MaxEventBytes) > c.MaxBatchBytes {
		r.Invalid("INGEST_MAX_EVENT_BYTES")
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
			r.Invalid(limit.name)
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

// String describes the configuration without the database URL, which holds a password.
func (c Config) String() string {
	return fmt.Sprintf("gateway on %s, env %s", c.Address(), c.AppEnv)
}
