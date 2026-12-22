package config

import (
	_ "embed"
	"net"
	"regexp"
	"strconv"
	"strings"
	"time"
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
func RelayKeys() []string { return names(relaySettingsJSON) }

// LoadRelay reads the relay's settings through lookup, which is os.LookupEnv outside tests.
func LoadRelay(lookup func(string) (string, bool)) (Relay, error) {
	r := newReader(lookup, "relay", RelayForbidden)
	cfg := Relay{
		AppEnv:       r.oneOf("APP_ENV", "local", "test"),
		AppVersion:   r.text("APP_VERSION", 50),
		LogLevel:     r.oneOf("LOG_LEVEL", "fatal", "error", "warn", "info", "debug", "trace", "silent"),
		DatabaseURL:  r.postgresURL("RELAY_DATABASE_URL"),
		BatchSize:    r.integer("RELAY_BATCH_SIZE", 1, 1000),
		PollInterval: time.Duration(r.integer("RELAY_POLL_INTERVAL_MS", 10, 60_000)) * time.Millisecond,
		// Well under the role's transaction_timeout of 15 seconds, so that a claim can still record its results.
		ProduceTimeout: time.Duration(r.integer("RELAY_PRODUCE_TIMEOUT_MS", 100, 10_000)) * time.Millisecond,
		MaxAttempts:    r.integer("RELAY_MAX_ATTEMPTS", 1, 100),
		Brokers:        r.loopbackBrokers("KAFKA_BROKERS"),
		ClientID:       r.matching("KAFKA_CLIENT_ID", kafkaName),
		Topic:          r.matching("KAFKA_TOPIC_EVENTS", kafkaName),
	}
	// The relay always works this way (ADR-0007, section 2). A setting that says otherwise is refused, rather
	// than ignored.
	r.oneOf("KAFKA_ACKS", "all")
	r.oneOf("KAFKA_AUTO_CREATE_TOPICS", "false")
	if len(r.err.Invalid) > 0 || len(r.err.Forbidden) > 0 {
		return Relay{}, r.err
	}
	return cfg, nil
}

// kafkaName is what Kafka allows in a topic name, and is enough for a client ID.
var kafkaName = regexp.MustCompile(`^[A-Za-z0-9._-]{1,249}$`)

func (r reader) matching(name string, pattern *regexp.Regexp) string {
	value, ok := r.get(name)
	if ok && !pattern.MatchString(value) {
		r.invalid(name)
	}
	return value
}

// loopbackBrokers accepts only brokers on this machine. The local broker has no authentication or encryption,
// and messages hold every organization's event attributes.
func (r reader) loopbackBrokers(name string) []string {
	value, ok := r.get(name)
	if !ok {
		return nil
	}
	brokers := strings.Split(value, ",")
	for _, broker := range brokers {
		host, port, err := net.SplitHostPort(broker)
		number, portErr := strconv.Atoi(port)
		ip := net.ParseIP(host)
		if err != nil || portErr != nil || number < 1 || number > 65_535 ||
			host != "localhost" && (ip == nil || !ip.IsLoopback()) {
			r.invalid(name)
			return nil
		}
	}
	return brokers
}
