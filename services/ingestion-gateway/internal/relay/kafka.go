package relay

import (
	"context"
	"errors"
	"net"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/twmb/franz-go/pkg/kerr"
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

// errRemoteBroker means a broker's address is not on this machine.
var errRemoteBroker = errors.New("the broker is not on this machine")

// loopbackDialer connects to this machine only. The setting names the first broker, but brokers then tell the client
// which addresses to use, so the check is made where connections are: after the name is resolved, before
// anything is sent. Messages hold every organization's event attributes, and nothing encrypts them.
func loopbackDialer(refused *atomic.Bool) Dialer {
	dialer := &net.Dialer{
		Timeout: 5 * time.Second,
		ControlContext: func(_ context.Context, _, address string, _ syscall.RawConn) error {
			host, _, err := net.SplitHostPort(address)
			if ip := net.ParseIP(host); err != nil || ip == nil || !ip.IsLoopback() {
				refused.Store(true)
				return errRemoteBroker
			}
			return nil
		},
	}
	return dialer.DialContext
}

// Dialer opens a connection to a broker.
type Dialer func(ctx context.Context, network, address string) (net.Conn, error)

// NewKafkaPublisher returns a publisher without connecting. Its producer is idempotent and waits for every
// in-sync replica, which are franz-go's defaults. It never creates a topic, and connects to
// this machine only. dial is nil outside tests.
func NewKafkaPublisher(brokers []string, clientID, topic string, dial Dialer) (Publisher, error) {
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
		dial = loopbackDialer(remote)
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

// errUnconfirmed means the wait ended before the broker answered.
var errUnconfirmed = errors.New("not confirmed in time")

func (p *kafkaPublisher) send(ctx context.Context, messages []Message) []error {
	type result struct {
		index int
		err   error
	}
	// Room for every result, so that one arriving after the wait ended blocks nothing.
	done := make(chan result, len(messages))
	results := make([]error, len(messages))
	for i, m := range messages {
		results[i] = errUnconfirmed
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
						results[i] = errRemoteBroker
					}
				}
			}
			return results
		}
	}
	return results
}

// classify separates a message's own failure from everything that is wrong with the broker, the topic or the
// network, which must never park a row. That includes INVALID_TIMESTAMP: a message carries the time it was sent, so
// Kafka refuses it when this machine's clock and the broker's are far apart, whatever the row holds.
func classify(err error) error {
	var code *kerr.Error
	if !errors.As(err, &code) {
		return err
	}
	switch code.Code {
	case kerr.MessageTooLarge.Code, kerr.RecordListTooLarge.Code, kerr.InvalidRecord.Code:
		return &RejectedError{Reason: code.Message}
	default:
		return err
	}
}

// describe names a broker failure safely for the log: Kafka's error code, or a kind. Other messages are not used.
func describe(err error) string {
	var code *kerr.Error
	switch {
	case errors.As(err, &code):
		return code.Message
	case errors.Is(err, errRemoteBroker):
		return errRemoteBroker.Error()
	case errors.Is(err, errUnconfirmed), errors.Is(err, context.DeadlineExceeded):
		return "timed out"
	default:
		return "no connection"
	}
}
