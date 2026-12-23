package config

import (
	_ "embed"

	"github.com/AmarnathCKR/continuity-os/services/internal/platform/settings"
)

// Replay holds every setting that replaying dead letters reads. It uses no database, so it gets no database URL.
type Replay struct {
	AppEnv     string
	AppVersion string

	Brokers         []string
	ClientID        string
	EventsTopic     string
	DeadLetterTopic string
}

//go:embed replay-settings.json
var replaySettingsJSON []byte

// ReplayKeys returns the setting names in replay-settings.json, which scripts/go-service.ts passes from .env.
func ReplayKeys() []string { return settings.Names(replaySettingsJSON) }

// ReplayForbidden lists the settings that must not reach the replay: every secret there is.
var ReplayForbidden = settings.AllSecretsBut("")

// LoadReplay reads the replay's settings through lookup, which is os.LookupEnv outside tests.
func LoadReplay(lookup func(string) (string, bool)) (Replay, error) {
	r := settings.NewReader(lookup, "dlq-replay", ReplayForbidden)
	cfg := Replay{
		AppEnv:          r.OneOf("APP_ENV", "local", "test"),
		AppVersion:      r.Text("APP_VERSION", 50),
		Brokers:         r.LoopbackBrokers("KAFKA_BROKERS"),
		ClientID:        r.Matching("KAFKA_CLIENT_ID", settings.KafkaName),
		EventsTopic:     r.Matching("KAFKA_TOPIC_EVENTS", settings.KafkaName),
		DeadLetterTopic: r.Matching("KAFKA_TOPIC_DEAD_LETTER", settings.KafkaName),
	}
	explainSameTopic(r, cfg.EventsTopic, cfg.DeadLetterTopic)
	r.OneOf("KAFKA_ACKS", "all")
	r.OneOf("KAFKA_AUTO_CREATE_TOPICS", "false")
	if err := r.Err(); err != nil {
		return Replay{}, err
	}
	return cfg, nil
}
