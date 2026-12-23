// Package config holds the event worker's settings. It reads only its own setting names, and refuses to start when
// another process's credentials are in its environment (ADR-0008, section 5).
package config

import (
	_ "embed"

	"github.com/AmarnathCKR/continuity-os/services/internal/platform/settings"
)

// Config holds every setting the worker reads (ADR-0007, section 7).
type Config struct {
	AppEnv     string
	AppVersion string
	LogLevel   string

	DatabaseURL string
	// A message that failed, or crashed the worker, this often goes to the dead-letter topic.
	MaxAttempts int

	Brokers         []string
	ClientID        string
	ConsumerGroup   string
	EventsTopic     string
	DeadLetterTopic string
}

//go:embed settings.json
var settingsJSON []byte

// Keys returns the setting names in settings.json, which scripts/go-service.ts passes from .env.
func Keys() []string { return settings.Names(settingsJSON) }

// Forbidden lists the settings that must not reach the worker.
var Forbidden = settings.AllSecretsBut("WORKER_DATABASE_URL")

const (
	consumerGroup = "continuityos-correlation-projector"
	// What .env.example held before the worker existed. `make setup` keeps existing values, so an older .env still
	// has it. It belongs to Milestone 3's evaluator, whose offsets the worker must not move.
	evaluatorGroup = "continuityos-event-evaluator"
)

func explainSameTopic(r settings.Reader, events, deadLetters string) {
	if events != "" && events == deadLetters {
		r.Explain("KAFKA_TOPIC_EVENTS and KAFKA_TOPIC_DEAD_LETTER are the same, so the worker would read its own dead letters")
	}
}

// Load reads the settings through lookup, which is os.LookupEnv outside tests.
func Load(lookup func(string) (string, bool)) (Config, error) {
	r := settings.NewReader(lookup, "worker", Forbidden)
	cfg := Config{
		AppEnv:          r.OneOf("APP_ENV", "local", "test"),
		AppVersion:      r.Text("APP_VERSION", 50),
		LogLevel:        r.OneOf("LOG_LEVEL", "fatal", "error", "warn", "info", "debug", "trace", "silent"),
		DatabaseURL:     r.PostgresURL("WORKER_DATABASE_URL"),
		MaxAttempts:     r.Integer("WORKER_MAX_ATTEMPTS", 1, 100),
		Brokers:         r.LoopbackBrokers("KAFKA_BROKERS"),
		ClientID:        r.Matching("KAFKA_CLIENT_ID", settings.KafkaName),
		ConsumerGroup:   r.Matching("KAFKA_CONSUMER_GROUP", settings.KafkaName),
		EventsTopic:     r.Matching("KAFKA_TOPIC_EVENTS", settings.KafkaName),
		DeadLetterTopic: r.Matching("KAFKA_TOPIC_DEAD_LETTER", settings.KafkaName),
	}
	if cfg.ConsumerGroup == evaluatorGroup {
		r.Explain("KAFKA_CONSUMER_GROUP is " + evaluatorGroup + ", which belongs to a later service; in .env, change it to " +
			"KAFKA_CONSUMER_GROUP=" + consumerGroup)
	}
	explainSameTopic(r, cfg.EventsTopic, cfg.DeadLetterTopic)
	// The worker always works this way (ADR-0007, section 2). A setting that says otherwise is refused, rather
	// than ignored.
	r.OneOf("KAFKA_ACKS", "all")
	r.OneOf("KAFKA_AUTO_CREATE_TOPICS", "false")
	if err := r.Err(); err != nil {
		return Config{}, err
	}
	return cfg, nil
}
