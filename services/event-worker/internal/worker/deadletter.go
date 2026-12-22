package worker

import (
	"strconv"
	"time"
)

// Why a message is on the dead-letter topic. The codes are part of its format.
const (
	// The value is not a message of the relay.
	ReasonInvalid = "INVALID_MESSAGE"
	// The organization has no such event: it does not exist, or it is another organization's.
	ReasonUnknownRecord = "UNKNOWN_RECORD"
	// The message disagrees with the stored event.
	ReasonMismatch = "EVENT_MISMATCH"
	// Row-level security refused what the message asked for.
	ReasonTenantRefused = "TENANT_REFUSED"
	// It failed for another reason, WORKER_MAX_ATTEMPTS times.
	ReasonFailed = "PROCESSING_FAILED"
	// The worker crashed on it, WORKER_MAX_ATTEMPTS times in a row.
	ReasonCrashLoop = "CRASH_LOOP"
)

// permanentError condemns a message: trying it again gives the same result. Text holds no value from the message.
type permanentError struct{ Reason, Text string }

func (e *permanentError) Error() string { return e.Reason + ": " + e.Text }

// Header is one header of a dead letter.
type Header struct{ Key, Value string }

// Header names of a dead letter.
const (
	headerReason    = "dlq-reason"
	headerMessage   = "dlq-message"
	headerTopic     = "dlq-source-topic"
	headerPartition = "dlq-source-partition"
	headerOffset    = "dlq-source-offset"
	headerAttempts  = "dlq-attempts"
	headerTime      = "dlq-time"
	headerGroup     = "dlq-consumer-group"
	// Only if the original key and value were left out, because Kafka refused the dead letter with them.
	headerOmitted = "dlq-omitted-bytes"
)

// deadLetterHeaders say why and where from. Nothing in them comes from the message's content.
func (w *worker) deadLetterHeaders(m Message, verdict *permanentError, attempts int, at time.Time) []Header {
	return []Header{
		{headerReason, verdict.Reason},
		{headerMessage, verdict.Text},
		{headerTopic, w.cfg.EventsTopic},
		{headerPartition, strconv.FormatInt(int64(m.Partition), 10)},
		{headerOffset, strconv.FormatInt(m.Offset, 10)},
		{headerAttempts, strconv.Itoa(attempts)},
		{headerTime, at.UTC().Format(time.RFC3339Nano)},
		{headerGroup, w.cfg.ConsumerGroup},
	}
}
