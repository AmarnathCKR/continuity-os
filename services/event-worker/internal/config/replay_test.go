package config

import (
	"errors"
	"reflect"
	"slices"
	"strings"
	"testing"

	"github.com/AmarnathCKR/continuity-os/services/internal/platform/settings"
)

func loadReplay(change ...string) (Replay, error) {
	env := map[string]string{}
	for _, name := range ReplayKeys() {
		env[name] = validEnv()[name]
	}
	for i := 0; i+1 < len(change); i += 2 {
		env[change[i]] = change[i+1]
	}
	return LoadReplay(func(name string) (string, bool) { v, ok := env[name]; return v, ok })
}

func TestLoadReplayReadsEverySetting(t *testing.T) {
	cfg, err := loadReplay()
	want := Replay{AppEnv: "local", AppVersion: "0.1.0", Brokers: []string{"127.0.0.1:9092", "localhost:9093"},
		ClientID: "continuityos-local", EventsTopic: "continuity.events.v1", DeadLetterTopic: "continuity.events.dlq.v1"}
	if err != nil || !reflect.DeepEqual(cfg, want) {
		t.Fatalf("got %#v, %v\nwant %#v", cfg, err, want)
	}
	var read []string
	_, _ = LoadReplay(func(name string) (string, bool) {
		if !slices.Contains(ReplayForbidden, name) {
			read = append(read, name)
		}
		return validEnv()[name], true
	})
	if !slices.Equal(read, ReplayKeys()) {
		t.Fatalf("LoadReplay reads %v\nreplay-settings.json lists %v", read, ReplayKeys())
	}
}

func TestTheReplayRefusesEverySecret(t *testing.T) {
	for _, name := range append([]string{"WORKER_DATABASE_URL"}, Forbidden...) {
		if _, err := loadReplay(name, ""); err == nil || !strings.Contains(err.Error(), name) || !strings.Contains(err.Error(), "make dlq-replay") {
			t.Errorf("%s: got %v", name, err)
		}
	}
}

func TestLoadReplayNamesInvalidSettings(t *testing.T) {
	for name, value := range map[string]string{
		"KAFKA_BROKERS": "10.0.0.1:9092", "KAFKA_TOPIC_EVENTS": "a/b", "KAFKA_TOPIC_DEAD_LETTER": "", "KAFKA_ACKS": "1",
		"KAFKA_AUTO_CREATE_TOPICS": "true", "KAFKA_CLIENT_ID": "a b",
	} {
		_, err := loadReplay(name, value)
		var cfgErr *settings.Error
		if !errors.As(err, &cfgErr) || !slices.Equal(cfgErr.Invalid, []string{name}) {
			t.Errorf("%s=%q: got %v", name, value, err)
		}
	}
	if _, err := loadReplay("KAFKA_TOPIC_DEAD_LETTER", "continuity.events.v1"); err == nil || !strings.Contains(err.Error(), "are the same") {
		t.Errorf("one topic: got %v", err)
	}
}
