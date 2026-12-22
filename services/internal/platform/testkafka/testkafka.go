//go:build integration && events

// Package testkafka gives tests topics of their own on the Kafka of `make events-up`. `make test-events` runs those
// tests; CI does not (ADR-0007, section 10).
package testkafka

import (
	"context"
	"os"
	"testing"
	"time"

	"github.com/AmarnathCKR/continuity-os/services/internal/platform/testdb"
	"github.com/twmb/franz-go/pkg/kerr"
	"github.com/twmb/franz-go/pkg/kgo"
	"github.com/twmb/franz-go/pkg/kmsg"
)

// Address is the broker of `make events-up`, unless TEST_KAFKA_BROKER names another.
func Address() string {
	if address := os.Getenv("TEST_KAFKA_BROKER"); address != "" {
		return address
	}
	return "127.0.0.1:9092"
}

// Admin returns a client, after checking that Kafka answers. It is closed when the test ends.
func Admin(t testing.TB) *kgo.Client {
	t.Helper()
	client, err := kgo.NewClient(kgo.SeedBrokers(Address()))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(client.Close)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if err := client.Ping(ctx); err != nil {
		t.Fatalf("Kafka does not answer at %s: run `make events-up`: %v", Address(), err)
	}
	return client
}

// NewTopic creates a topic for this test, and deletes it when the test ends.
func NewTopic(t testing.TB, partitions int32, configs map[string]string) string {
	t.Helper()
	client := Admin(t)
	name := "continuityos-test-" + testdb.Random(6)
	topic := kmsg.NewCreateTopicsRequestTopic()
	topic.Topic, topic.NumPartitions, topic.ReplicationFactor = name, partitions, 1
	for key, value := range configs {
		config := kmsg.NewCreateTopicsRequestTopicConfig()
		config.Name, config.Value = key, &value
		topic.Configs = append(topic.Configs, config)
	}
	request := kmsg.NewCreateTopicsRequest()
	request.Topics = append(request.Topics, topic)
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	response, err := request.RequestWith(ctx, client)
	if err == nil {
		err = kerr.ErrorForCode(response.Topics[0].ErrorCode)
	}
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		remove := kmsg.NewDeleteTopicsRequest()
		remove.TopicNames = []string{name}
		target := kmsg.NewDeleteTopicsRequestTopic()
		target.Topic = &name
		remove.Topics = append(remove.Topics, target)
		_, _ = remove.RequestWith(ctx, client)
	})
	return name
}
