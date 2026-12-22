package config

import (
	_ "embed"
	"time"

	"github.com/AmarnathCKR/continuity-os/services/internal/platform/settings"
)

// Relay holds every setting the outbox relay reads (ADR-0007, section 5).
type Relay struct {
	AppEnv     string
	AppVersion string
	LogLevel   string

	DatabaseURL string
	// Rows claimed at once.
	BatchSize    int
	PollInterval time.Duration
	// How long one claim waits for Kafka.
	ProduceTimeout time.Duration
	// A row that failed this often for a reason of its own is parked.
	MaxAttempts int

	Brokers  []string
	ClientID string
	Topic    string
}

//go:embed relay-settings.json
var relaySettingsJSON []byte

// RelayKeys returns the setting names in relay-settings.json, which scripts/go-service.ts passes from .env.
func RelayKeys() []string { return settings.Names(relaySettingsJSON) }

// LoadRelay reads the relay's settings through lookup, which is os.LookupEnv outside tests.
func LoadRelay(lookup func(string) (string, bool)) (Relay, error) {
	r := settings.NewReader(lookup, "relay", RelayForbidden)
	cfg := Relay{
		AppEnv:       r.OneOf("APP_ENV", "local", "test"),
		AppVersion:   r.Text("APP_VERSION", 50),
		LogLevel:     r.OneOf("LOG_LEVEL", "fatal", "error", "warn", "info", "debug", "trace", "silent"),
		DatabaseURL:  r.PostgresURL("RELAY_DATABASE_URL"),
		BatchSize:    r.Integer("RELAY_BATCH_SIZE", 1, 1000),
		PollInterval: time.Duration(r.Integer("RELAY_POLL_INTERVAL_MS", 10, 60_000)) * time.Millisecond,
		// Well under the role's transaction_timeout of 15 seconds, so that a claim can still record its results.
		ProduceTimeout: time.Duration(r.Integer("RELAY_PRODUCE_TIMEOUT_MS", 100, 10_000)) * time.Millisecond,
		MaxAttempts:    r.Integer("RELAY_MAX_ATTEMPTS", 1, 100),
		Brokers:        r.LoopbackBrokers("KAFKA_BROKERS"),
		ClientID:       r.Matching("KAFKA_CLIENT_ID", settings.KafkaName),
		Topic:          r.Matching("KAFKA_TOPIC_EVENTS", settings.KafkaName),
	}
	// The relay always works this way (ADR-0007, section 2). A setting that says otherwise is refused, rather
	// than ignored.
	r.OneOf("KAFKA_ACKS", "all")
	r.OneOf("KAFKA_AUTO_CREATE_TOPICS", "false")
	if err := r.Err(); err != nil {
		return Relay{}, err
	}
	return cfg, nil
}
