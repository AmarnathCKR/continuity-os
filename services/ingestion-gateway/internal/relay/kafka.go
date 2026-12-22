package relay

import (
	"context"
	"errors"
	"sync/atomic"
	"time"

	"github.com/AmarnathCKR/continuity-os/services/internal/platform/broker"
	"github.com/twmb/franz-go/pkg/kgo"
)

// Publisher sends messages to the stream.
type Publisher interface {
	// Publish waits until every message is confirmed or ctx ends, and returns one result for each: nil once Kafka
	// has it on every in-sync replica, a *RejectedError for the message's own failure, or any other error if the
	// broker did not confirm it. An unconfirmed message may still arrive.
	Publish(ctx context.Context, messages []Message) []error
	// Close abandons what is not confirmed.
	Close()
}

// maxBatchBytes is below the topic's max.message.bytes (1 MiB), which bounds a whole batch.
const maxBatchBytes = 900_000

// contentType marks a structured-mode CloudEvent (CloudEvents Kafka protocol binding).
const contentType = "application/cloudevents+json; charset=utf-8"

type kafkaPublisher struct {
	client *kgo.Client
	// Whether a connection to another machine was refused, for the log.
	remote *atomic.Bool
}

// NewKafkaPublisher returns a publisher without connecting. Its producer is idempotent and waits for every
// in-sync replica, which are franz-go's defaults. It never creates a topic, and connects to
// this machine only. dial is nil outside tests.
func NewKafkaPublisher(brokers []string, clientID, topic string, dial broker.Dialer) (Publisher, error) {
	options := []kgo.Opt{
		kgo.SeedBrokers(brokers...),
		kgo.ClientID(clientID),
		kgo.DefaultProduceTopic(topic),
		kgo.RequiredAcks(kgo.AllISRAcks()),
		kgo.ProducerBatchMaxBytes(maxBatchBytes),
		// A claim's messages are handed over together. This lets them share requests, rather than each go alone.
		kgo.ProducerLinger(5 * time.Millisecond),
	}
	remote := &atomic.Bool{}
	if dial == nil {
		dial = broker.LoopbackDialer(remote)
	}
	client, err := kgo.NewClient(append(options, kgo.Dialer(dial))...)
	if err != nil {
		return nil, err
	}
	return &kafkaPublisher{client: client, remote: remote}, nil
}

func (p *kafkaPublisher) Close() { p.client.Close() }

func (p *kafkaPublisher) Publish(ctx context.Context, messages []Message) []error {
	results := p.send(ctx, messages)
	if len(messages) == 1 {
		return results
	}
	// Kafka judges a batch as a whole, so one bad message fails those that share its batch. Each is sent again
	// alone, so that only the bad one is blamed.
	for i, err := range results {
		var rejected *RejectedError
		if errors.As(err, &rejected) {
			results[i] = p.send(ctx, messages[i:i+1])[0]
		}
	}
	return results
}

func (p *kafkaPublisher) send(ctx context.Context, messages []Message) []error {
	type result struct {
		index int
		err   error
	}
	// Room for every result, so that one arriving after the wait ended blocks nothing.
	done := make(chan result, len(messages))
	results := make([]error, len(messages))
	for i, m := range messages {
		results[i] = broker.ErrUnconfirmed
		record := &kgo.Record{Key: m.Key, Value: m.Value,
			Headers: []kgo.RecordHeader{{Key: "content-type", Value: []byte(contentType)}}}
		p.client.Produce(ctx, record, func(_ *kgo.Record, err error) { done <- result{i, err} })
	}
	for range messages {
		select {
		case r := <-done:
			results[r.index] = classify(r.err)
		case <-ctx.Done():
			// The client does not give up on a message the broker may already have, so this stops waiting instead.
			if p.remote.Load() {
				for i, err := range results {
					if err != nil {
						results[i] = broker.ErrRemote
					}
				}
			}
			return results
		}
	}
	return results
}

// classify separates a message's own failure from everything else, which must never park a row.
func classify(err error) error {
	if broker.IsRejected(err) {
		return &RejectedError{Reason: broker.Describe(err)}
	}
	return err
}
