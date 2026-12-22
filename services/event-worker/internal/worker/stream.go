package worker

import "context"

// Message is one message of the event topic.
type Message struct {
	Partition int32
	Offset    int64
	// For the commit: it lets Kafka notice that a partition's log was replaced.
	LeaderEpoch int32
	Key, Value  []byte
	// Whether it is where this worker starts on the partition: the first message since the partition was assigned. Its
	// offset is the group's committed offset or, if there is none or it is gone, the first that Kafka still has.
	First bool
	// Zero, except for a batch that the worker cannot read: then this stands for the whole batch, whose messages are
	// unknown, and is the offset after its last one.
	UnreadableUntil int64
}

// Backlog is what waits on the topics.
type Backlog struct {
	// Messages after the group's committed offset, for each partition assigned to this worker.
	Lag map[int32]int64
	// Messages on the dead-letter topic.
	DeadLetters int64
}

// Stream is one membership of the consumer group. After any error but a dead letter's it is closed and another is
// opened, which starts at the committed offsets: a client that lost its membership can hold positions past messages
// that were never committed.
type Stream interface {
	// Poll waits for messages, in order for each partition. Their partitions stay this worker's until the next Poll,
	// unless Kafka gives up on the worker first; then Commit fails.
	Poll(ctx context.Context) ([]Message, error)
	// Commit moves the group's offset past the message, and returns once Kafka has confirmed it. It can wait for a
	// rebalance. The end of ctx does not interrupt it, but shortens the wait.
	Commit(ctx context.Context, m Message) error
	// DeadLetter returns once Kafka has the dead letter on every in-sync replica. broker.IsRejected tells whether an
	// error is the dead letter's own fault. After any other, it can be tried again on the same stream.
	DeadLetter(ctx context.Context, key, value []byte, headers []Header) error
	// Backlog may be called while another method runs.
	Backlog(ctx context.Context) (Backlog, error)
	// Close leaves the group, so that another worker can take over at once.
	Close()
}
