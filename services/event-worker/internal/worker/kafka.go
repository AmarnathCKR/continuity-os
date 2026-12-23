package worker

import (
	"context"
	"errors"
	"fmt"
	"maps"
	"slices"
	"sync"
	"sync/atomic"
	"time"

	"github.com/AmarnathCKR/continuity-os/services/event-worker/internal/config"
	"github.com/AmarnathCKR/continuity-os/services/internal/platform/broker"
	"github.com/twmb/franz-go/pkg/kerr"
	"github.com/twmb/franz-go/pkg/kgo"
	"github.com/twmb/franz-go/pkg/kmsg"
)

const (
	// Messages handled between two polls. A rebalance waits for them.
	pollSize = 100
	// How soon Kafka gives a crashed worker's partitions to another, or to the same one after a restart.
	sessionTimeout = 10 * time.Second
	// How long a rebalance waits for a worker that is busy with a message, before Kafka goes on without it.
	rebalanceTimeout = 20 * time.Second
	kafkaTimeout     = 5 * time.Second
	leaveTimeout     = 2 * time.Second
	// The dead-letter topic's max.message.bytes. A message fits on both topics, unless its headers make it too large.
	maxDeadLetterBytes = 1_048_588
	// The topic limits a batch only as it is compressed. The relay's hold at most 900,000 bytes before that.
	maxExpandedBytes = 4 << 20
)

// KafkaOptions are for tests. The zero value is what the program uses.
type KafkaOptions struct {
	// Opens every connection; one that reaches this machine only by default.
	Dial                             broker.Dialer
	SessionTimeout, RebalanceTimeout time.Duration
}

// dialer reaches this machine only, unless a test says otherwise. remote is set when a connection was refused.
func (o KafkaOptions) dialer(remote *atomic.Bool) broker.Dialer {
	if o.Dial != nil {
		return o.Dial
	}
	return broker.LoopbackDialer(remote)
}

type kafkaStream struct {
	cfg config.Config
	// Every client connects through it, because brokers tell clients which addresses to use.
	dial broker.Dialer
	// Whether a connection to another machine was refused, for the log.
	remote *atomic.Bool
	// How long a commit may wait: for a worker that is busy, for one that died meanwhile, and for its answer.
	commitTimeout time.Duration

	consumer *kgo.Client
	// Ends the consumer's requests.
	abort       context.CancelFunc
	deadLetters *sender
	// An error that came together with messages, for the next Poll.
	pending error

	deadLetterPartitions []int32

	mu sync.Mutex
	// The partitions assigned to this worker. True until the partition's first message was polled.
	assigned map[int32]bool
}

// OpenKafka joins the consumer group. It fails if Kafka does not answer or a topic is missing; it never creates one.
func OpenKafka(ctx context.Context, cfg config.Config, o KafkaOptions) (Stream, error) {
	s, err := newKafkaStream(cfg, o)
	if err != nil {
		return nil, err
	}
	if err := s.checkTopics(ctx); err != nil {
		s.Close()
		return nil, s.explain(err)
	}
	return s, nil
}

func newKafkaStream(cfg config.Config, o KafkaOptions) (*kafkaStream, error) {
	s := &kafkaStream{cfg: cfg, remote: &atomic.Bool{}, assigned: map[int32]bool{}}
	s.dial = o.dialer(s.remote)
	if o.SessionTimeout == 0 {
		o.SessionTimeout = sessionTimeout
	}
	if o.RebalanceTimeout == 0 {
		o.RebalanceTimeout = rebalanceTimeout
	}
	s.deadLetters = &sender{brokers: cfg.Brokers, clientID: cfg.ClientID, topic: cfg.DeadLetterTopic, dial: s.dial}
	s.commitTimeout = o.RebalanceTimeout + o.SessionTimeout + kafkaTimeout
	ctx, abort := context.WithCancel(context.Background())
	s.abort = abort
	consumer, err := kgo.NewClient(
		kgo.WithContext(ctx),
		kgo.SeedBrokers(cfg.Brokers...),
		kgo.ClientID(cfg.ClientID),
		kgo.Dialer(s.dial),
		kgo.ConsumerGroup(cfg.ConsumerGroup),
		kgo.ConsumeTopics(cfg.EventsTopic),
		// Also for a new group, and for one whose offset Kafka no longer has. Repeats are harmless; gaps are not.
		kgo.ConsumeResetOffset(kgo.NewOffset().AtStart()),
		// Offsets are committed by Commit alone, and a partition is given up only between two polls.
		kgo.DisableAutoCommit(),
		kgo.BlockRebalanceOnPoll(),
		kgo.SessionTimeout(o.SessionTimeout),
		kgo.HeartbeatInterval(o.SessionTimeout/5),
		kgo.RebalanceTimeout(o.RebalanceTimeout),
		kgo.MaxDecompressBatchBytes(maxExpandedBytes),
		// Called for newly assigned partitions, once their committed offsets are known.
		kgo.AdjustFetchOffsetsFn(func(_ context.Context, offsets map[string]map[int32]kgo.Offset) (map[string]map[int32]kgo.Offset, error) {
			s.mu.Lock()
			defer s.mu.Unlock()
			for partition := range offsets[cfg.EventsTopic] {
				s.assigned[partition] = true
			}
			return offsets, nil
		}),
		kgo.OnPartitionsRevoked(s.unassign),
		kgo.OnPartitionsLost(s.unassign),
	)
	if err != nil {
		abort()
		return nil, err
	}
	s.consumer = consumer
	return s, nil
}

func (s *kafkaStream) unassign(_ context.Context, _ *kgo.Client, partitions map[string][]int32) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, partition := range partitions[s.cfg.EventsTopic] {
		delete(s.assigned, partition)
	}
}

// explain names a refused connection to another machine, for which the client can report another error.
func (s *kafkaStream) explain(err error) error {
	if err != nil && s.remote.Load() {
		return broker.ErrRemote
	}
	return err
}

func (s *kafkaStream) checkTopics(ctx context.Context) error {
	ctx, cancel := context.WithTimeout(ctx, kafkaTimeout)
	defer cancel()
	partitions, err := topicPartitions(ctx, s.consumer, s.cfg.EventsTopic, s.cfg.DeadLetterTopic)
	s.deadLetterPartitions = partitions[s.cfg.DeadLetterTopic]
	return err
}

// topicPartitions fails if a topic is missing.
func topicPartitions(ctx context.Context, client *kgo.Client, names ...string) (map[string][]int32, error) {
	request := kmsg.NewMetadataRequest()
	for _, name := range names {
		topic := kmsg.NewMetadataRequestTopic()
		topic.Topic = &name
		request.Topics = append(request.Topics, topic)
	}
	response, err := request.RequestWith(ctx, client)
	if err != nil {
		return nil, err
	}
	partitions := map[string][]int32{}
	for _, topic := range response.Topics {
		if err := kerr.ErrorForCode(topic.ErrorCode); err != nil {
			return nil, err
		}
		if topic.Topic != nil {
			for _, partition := range topic.Partitions {
				partitions[*topic.Topic] = append(partitions[*topic.Topic], partition.Partition)
			}
		}
	}
	return partitions, nil
}

func (s *kafkaStream) Close() {
	s.deadLetters.close()
	// Leaving takes long without Kafka, and while joining: Kafka answers a join only when every other member is ready.
	// The group then drops this member by itself. The client waits for its requests, so they must be ended.
	ctx, cancel := context.WithTimeout(context.Background(), leaveTimeout)
	defer cancel()
	s.consumer.AllowRebalance()
	_ = s.consumer.LeaveGroupContext(ctx)
	s.abort()
	s.consumer.Close()
}

func (s *kafkaStream) Poll(ctx context.Context) ([]Message, error) {
	if err := s.pending; err != nil {
		return nil, s.explain(err)
	}
	s.consumer.AllowRebalance()
	fetches := s.consumer.PollRecords(ctx, pollSize)
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	var unreadable []*kgo.ErrDecompressTooLarge
	fetches.EachError(func(_ string, _ int32, err error) {
		// The client reads no more of such a partition, so once the batch is dead-lettered the stream must start again.
		s.pending = errors.Join(s.pending, err)
		if batch, ok := errors.AsType[*kgo.ErrDecompressTooLarge](err); ok {
			unreadable = append(unreadable, batch)
		}
	})
	s.mu.Lock()
	defer s.mu.Unlock()
	var messages []Message
	add := func(m Message) {
		if m.First = s.assigned[m.Partition]; m.First {
			s.assigned[m.Partition] = false
		}
		messages = append(messages, m)
	}
	fetches.EachRecord(func(r *kgo.Record) {
		add(Message{Partition: r.Partition, Offset: r.Offset, LeaderEpoch: r.LeaderEpoch, Key: r.Key, Value: r.Value})
	})
	for _, batch := range unreadable {
		add(Message{Partition: batch.Partition, Offset: batch.Offset, LeaderEpoch: batch.Epoch, UnreadableUntil: batch.NextOffset})
	}
	if len(messages) == 0 && s.pending != nil {
		return nil, s.explain(s.pending)
	}
	return messages, nil
}

func (s *kafkaStream) Commit(ctx context.Context, m Message) error {
	// The client holds commits back while it joins the group again, which waits for every other worker.
	waiting, cancel := context.WithTimeout(context.WithoutCancel(ctx), s.commitTimeout)
	defer cancel()
	defer context.AfterFunc(ctx, func() { time.AfterFunc(kafkaTimeout, cancel) })()
	last := m.Offset
	if m.UnreadableUntil > 0 {
		last = m.UnreadableUntil - 1
	}
	return s.explain(s.consumer.CommitRecords(waiting, &kgo.Record{Topic: s.cfg.EventsTopic, Partition: m.Partition,
		Offset: last, LeaderEpoch: m.LeaderEpoch}))
}

func (s *kafkaStream) DeadLetter(ctx context.Context, key, value []byte, headers []Header) error {
	record := &kgo.Record{Key: key, Value: value}
	for _, h := range headers {
		record.Headers = append(record.Headers, kgo.RecordHeader{Key: h.Key, Value: []byte(h.Value)})
	}
	return s.explain(s.deadLetters.send(ctx, record))
}

// sender puts single messages on one topic.
type sender struct {
	brokers         []string
	clientID, topic string
	dial            broker.Dialer
	// Nil until the first message, and after a failure: a client does not give up on a message the broker may already
	// have, so trying again on it would add copies.
	client *kgo.Client
}

func (s *sender) close() {
	if s.client != nil {
		s.client.Close()
		s.client = nil
	}
}

// send returns once Kafka has the message on every in-sync replica, or when it has waited long enough.
func (s *sender) send(ctx context.Context, record *kgo.Record) error {
	if s.client == nil {
		client, err := kgo.NewClient(
			kgo.SeedBrokers(s.brokers...),
			kgo.ClientID(s.clientID),
			kgo.Dialer(s.dial),
			kgo.DefaultProduceTopic(s.topic),
			kgo.RequiredAcks(kgo.AllISRAcks()),
			kgo.ProducerBatchMaxBytes(maxDeadLetterBytes),
		)
		if err != nil {
			return err
		}
		s.client = client
	}
	ctx, cancel := context.WithTimeout(ctx, kafkaTimeout)
	defer cancel()
	// Room for the result, so that one arriving after the wait ended blocks nothing.
	done := make(chan error, 1)
	s.client.Produce(ctx, record, func(_ *kgo.Record, err error) { done <- err })
	var err error
	select {
	case err = <-done:
	case <-ctx.Done():
		err = broker.ErrUnconfirmed
	}
	if err != nil {
		s.close()
	}
	return err
}

// Timestamps that ListOffsets understands as the two ends of a partition.
const (
	latest   = -1
	earliest = -2
)

// Backlog compares the ends of the partitions with the committed offsets.
func (s *kafkaStream) Backlog(ctx context.Context) (Backlog, error) {
	ctx, cancel := context.WithTimeout(ctx, kafkaTimeout)
	defer cancel()
	s.mu.Lock()
	partitions := slices.Collect(maps.Keys(s.assigned))
	s.mu.Unlock()
	// Before the ends, which only grow, so that a commit in between does not make the lag negative.
	committed := s.consumer.CommittedOffsets()[s.cfg.EventsTopic]
	wanted := map[string][]int32{s.cfg.DeadLetterTopic: s.deadLetterPartitions}
	if len(partitions) > 0 {
		wanted[s.cfg.EventsTopic] = partitions
	}
	starts, err := listOffsets(ctx, s.consumer, wanted, earliest)
	if err != nil {
		return Backlog{}, s.explain(err)
	}
	ends, err := listOffsets(ctx, s.consumer, wanted, latest)
	if err != nil {
		return Backlog{}, s.explain(err)
	}
	b := Backlog{Lag: map[int32]int64{}}
	for _, partition := range partitions {
		at := partitionOf{s.cfg.EventsTopic, partition}
		// Nothing committed yet, or retention deleted what comes next: reading goes on at the start.
		next := starts[at]
		if offset, ok := committed[partition]; ok {
			next = max(next, offset.Offset)
		}
		b.Lag[partition] = max(0, ends[at]-next)
	}
	for _, partition := range s.deadLetterPartitions {
		at := partitionOf{s.cfg.DeadLetterTopic, partition}
		b.DeadLetters += ends[at] - starts[at]
	}
	return b, nil
}

type partitionOf struct {
	topic     string
	partition int32
}

// listOffsets finds, on each partition, the first message at or after a timestamp in milliseconds, or one of its ends.
func listOffsets(ctx context.Context, client *kgo.Client, wanted map[string][]int32, timestamp int64) (map[partitionOf]int64, error) {
	request := kmsg.NewListOffsetsRequest()
	for name, partitions := range wanted {
		topic := kmsg.NewListOffsetsRequestTopic()
		topic.Topic = name
		for _, number := range partitions {
			partition := kmsg.NewListOffsetsRequestTopicPartition()
			partition.Partition, partition.Timestamp = number, timestamp
			topic.Partitions = append(topic.Partitions, partition)
		}
		request.Topics = append(request.Topics, topic)
	}
	response, err := request.RequestWith(ctx, client)
	if err != nil {
		return nil, err
	}
	offsets := map[partitionOf]int64{}
	for _, topic := range response.Topics {
		for _, partition := range topic.Partitions {
			if err := kerr.ErrorForCode(partition.ErrorCode); err != nil {
				return nil, err
			}
			offsets[partitionOf{topic.Topic, partition.Partition}] = partition.Offset
		}
	}
	for name, partitions := range wanted {
		for _, number := range partitions {
			if _, ok := offsets[partitionOf{name, number}]; !ok {
				return nil, fmt.Errorf("no offset for partition %d", number)
			}
		}
	}
	return offsets, nil
}
