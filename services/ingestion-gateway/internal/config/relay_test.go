package config

import (
	"errors"
	"reflect"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/AmarnathCKR/continuity-os/services/internal/platform/settings"
)

func validRelayEnv() map[string]string {
	return map[string]string{
		"APP_ENV": "local", "APP_VERSION": "0.1.0", "LOG_LEVEL": "info",
		"RELAY_DATABASE_URL": "postgresql://continuityos_relay:pw-not-real@localhost:5432/continuityos",
		"RELAY_BATCH_SIZE":   "100", "RELAY_POLL_INTERVAL_MS": "200", "RELAY_PRODUCE_TIMEOUT_MS": "5000",
		"RELAY_MAX_ATTEMPTS": "5", "KAFKA_BROKERS": "127.0.0.1:9092,localhost:9093", "KAFKA_CLIENT_ID": "continuityos-local",
		"KAFKA_TOPIC_EVENTS": "continuity.events.v1", "KAFKA_ACKS": "all", "KAFKA_AUTO_CREATE_TOPICS": "false",
	}
}

func TestLoadRelayReadsEverySetting(t *testing.T) {
	cfg, err := LoadRelay(lookupIn(validRelayEnv()))
	if err != nil {
		t.Fatal(err)
	}
	want := Relay{
		AppEnv: "local", AppVersion: "0.1.0", LogLevel: "info",
		DatabaseURL: validRelayEnv()["RELAY_DATABASE_URL"], BatchSize: 100, PollInterval: 200 * time.Millisecond,
		ProduceTimeout: 5 * time.Second, MaxAttempts: 5, Brokers: []string{"127.0.0.1:9092", "localhost:9093"},
		ClientID: "continuityos-local", Topic: "continuity.events.v1",
	}
	if !reflect.DeepEqual(cfg, want) {
		t.Fatalf("got %#v\nwant %#v", cfg, want)
	}
}

func TestRelaySettingsFileListsExactlyTheNamesRead(t *testing.T) {
	var read []string
	_, _ = LoadRelay(func(name string) (string, bool) {
		if !slices.Contains(RelayForbidden, name) {
			read = append(read, name)
		}
		return validRelayEnv()[name], true
	})
	if !slices.Equal(read, RelayKeys()) {
		t.Fatalf("LoadRelay reads %v\nrelay-settings.json lists %v", read, RelayKeys())
	}
}

func TestTheRelayRefusesEverySecretButItsOwn(t *testing.T) {
	// The two lists differ only in each program's own URL.
	for _, name := range Forbidden {
		if name != "RELAY_DATABASE_URL" && !slices.Contains(RelayForbidden, name) {
			t.Errorf("%s may reach the relay", name)
		}
	}
	if slices.Contains(RelayForbidden, "RELAY_DATABASE_URL") || !slices.Contains(RelayForbidden, "INGEST_DATABASE_URL") {
		t.Error("the relay must read its own URL and refuse the gateway's")
	}
	env := validRelayEnv()
	env["INGEST_DATABASE_URL"] = ""
	_, err := LoadRelay(lookupIn(env))
	if err == nil || !strings.Contains(err.Error(), "INGEST_DATABASE_URL") || !strings.Contains(err.Error(), "make relay") {
		t.Fatalf("got %v", err)
	}
}

func TestLoadRelayNamesInvalidSettings(t *testing.T) {
	for name, values := range map[string][]string{
		"RELAY_DATABASE_URL":       {"", "mysql://localhost/x"},
		"RELAY_BATCH_SIZE":         {"0", "1001", "x"},
		"RELAY_POLL_INTERVAL_MS":   {"9", "60001"},
		"RELAY_PRODUCE_TIMEOUT_MS": {"99", "10001"},
		"RELAY_MAX_ATTEMPTS":       {"0", "101"},
		// The broker has no authentication or encryption, so it must be on this machine.
		"KAFKA_BROKERS":            {"", "kafka.example.test:9092", "10.0.0.1:9092", "127.0.0.1", "127.0.0.1:0", "127.0.0.1:9092,10.0.0.1:9092", "127.0.0.1:9092,"},
		"KAFKA_CLIENT_ID":          {"", "a b"},
		"KAFKA_TOPIC_EVENTS":       {"", "a/b"},
		"KAFKA_ACKS":               {"1", "0", ""},
		"KAFKA_AUTO_CREATE_TOPICS": {"true", ""},
	} {
		for _, value := range values {
			env := validRelayEnv()
			env[name] = value
			_, err := LoadRelay(lookupIn(env))
			var cfgErr *settings.Error
			if !errors.As(err, &cfgErr) || !slices.Equal(cfgErr.Invalid, []string{name}) {
				t.Errorf("%s=%q: got %v", name, value, err)
			}
		}
	}
}
