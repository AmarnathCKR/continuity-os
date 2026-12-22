package config

import (
	"errors"
	"reflect"
	"slices"
	"strings"
	"testing"

	"github.com/AmarnathCKR/continuity-os/services/internal/platform/settings"
)

func validEnv() map[string]string {
	return map[string]string{
		"APP_ENV": "local", "APP_VERSION": "0.1.0", "LOG_LEVEL": "info",
		"WORKER_DATABASE_URL": "postgresql://continuityos_worker:pw-not-real@localhost:5432/continuityos",
		"WORKER_MAX_ATTEMPTS": "5", "KAFKA_BROKERS": "127.0.0.1:9092,localhost:9093", "KAFKA_CLIENT_ID": "continuityos-local",
		"KAFKA_CONSUMER_GROUP": "continuityos-correlation-projector", "KAFKA_TOPIC_EVENTS": "continuity.events.v1",
		"KAFKA_TOPIC_DEAD_LETTER": "continuity.events.dlq.v1", "KAFKA_ACKS": "all", "KAFKA_AUTO_CREATE_TOPICS": "false",
	}
}

func load(change ...string) (Config, error) {
	env := validEnv()
	for i := 0; i+1 < len(change); i += 2 {
		env[change[i]] = change[i+1]
	}
	return Load(func(name string) (string, bool) { v, ok := env[name]; return v, ok })
}

func TestLoadReadsEverySetting(t *testing.T) {
	cfg, err := load()
	if err != nil {
		t.Fatal(err)
	}
	want := Config{
		AppEnv: "local", AppVersion: "0.1.0", LogLevel: "info",
		DatabaseURL: validEnv()["WORKER_DATABASE_URL"], MaxAttempts: 5, Brokers: []string{"127.0.0.1:9092", "localhost:9093"},
		ClientID: "continuityos-local", ConsumerGroup: "continuityos-correlation-projector",
		EventsTopic: "continuity.events.v1", DeadLetterTopic: "continuity.events.dlq.v1",
	}
	if !reflect.DeepEqual(cfg, want) {
		t.Fatalf("got %#v\nwant %#v", cfg, want)
	}
}

func TestTheSettingsFileListsExactlyTheNamesRead(t *testing.T) {
	var read []string
	_, _ = Load(func(name string) (string, bool) {
		if !slices.Contains(Forbidden, name) {
			read = append(read, name)
		}
		return validEnv()[name], true
	})
	if !slices.Equal(read, Keys()) {
		t.Fatalf("Load reads %v\nsettings.json lists %v", read, Keys())
	}
}

func TestTheWorkerRefusesEverySecretButItsOwn(t *testing.T) {
	if slices.Contains(Forbidden, "WORKER_DATABASE_URL") {
		t.Error("the worker must read its own URL")
	}
	for _, name := range []string{"DATABASE_URL", "RELAY_DATABASE_URL", "POSTGRES_PASSWORD", "PGPASSWORD"} {
		_, err := load(name, "")
		if err == nil || !strings.Contains(err.Error(), name) || !strings.Contains(err.Error(), "make worker") {
			t.Errorf("%s: got %v", name, err)
		}
	}
}

func TestLoadNamesInvalidSettings(t *testing.T) {
	for name, values := range map[string][]string{
		"WORKER_DATABASE_URL": {"", "mysql://localhost/x"},
		"WORKER_MAX_ATTEMPTS": {"", "0", "101", "x"},
		// The broker has no authentication or encryption, so it must be on this machine.
		"KAFKA_BROKERS":            {"", "kafka.example.test:9092", "10.0.0.1:9092", "127.0.0.1:9092,10.0.0.1:9092"},
		"KAFKA_CLIENT_ID":          {"", "a b"},
		"KAFKA_CONSUMER_GROUP":     {"", "a b"},
		"KAFKA_TOPIC_EVENTS":       {"", "a/b"},
		"KAFKA_TOPIC_DEAD_LETTER":  {"", "a/b"},
		"KAFKA_ACKS":               {"1", ""},
		"KAFKA_AUTO_CREATE_TOPICS": {"true", ""},
	} {
		for _, value := range values {
			_, err := load(name, value)
			var cfgErr *settings.Error
			if !errors.As(err, &cfgErr) || !slices.Equal(cfgErr.Invalid, []string{name}) {
				t.Errorf("%s=%q: got %v", name, value, err)
			}
		}
	}
}

// `make setup` keeps the values of an older .env, so the message must say what to change.
func TestTheOldConsumerGroupIsRefusedWithTheFix(t *testing.T) {
	_, err := load("KAFKA_CONSUMER_GROUP", "continuityos-event-evaluator")
	if err == nil || !strings.Contains(err.Error(), "in .env, change it to KAFKA_CONSUMER_GROUP=continuityos-correlation-projector") {
		t.Fatalf("got %v", err)
	}
}

func TestTheTwoTopicsMustDiffer(t *testing.T) {
	_, err := load("KAFKA_TOPIC_DEAD_LETTER", "continuity.events.v1")
	if err == nil || !strings.Contains(err.Error(), "KAFKA_TOPIC_DEAD_LETTER") {
		t.Fatalf("got %v", err)
	}
}
