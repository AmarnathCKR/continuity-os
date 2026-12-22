// Package relay publishes stored events to the stream: it drains event_outbox into Kafka, one relay at a time
// (ADR-0007, section 5). Delivery is at least once: a row is deleted only after Kafka has confirmed its
// message, so a crash in between publishes it again.
package relay

import (
	"bytes"
	"encoding/json"
	"time"

	"github.com/jackc/pgx/v5/pgtype"
)

// event is a queued event's typed attributes, all the relay may read. It never reads the event's data.
type event struct {
	RecordID, TenantID                 string
	ProjectID, SystemID, EnvironmentID string
	// Empty for none.
	ServiceID                string
	EventID, Source, Type    string
	EventTime, ReceivedAt    pgtype.Timestamptz
	CorrelationID            string
	CausationID, Traceparent string
}

// Message is one Kafka record.
type Message struct {
	RecordID   string
	Key, Value []byte
}

// value is the CloudEvent on the stream: the event's attributes without data, so that consumers read the body
// from PostgreSQL under their tenant's context.
type value struct {
	SpecVersion     string `json:"specversion"`
	ID              string `json:"id"`
	Source          string `json:"source"`
	Type            string `json:"type"`
	Time            string `json:"time"`
	CorrelationID   string `json:"correlationid"`
	CausationID     string `json:"causationid,omitempty"`
	Traceparent     string `json:"traceparent,omitempty"`
	TenantID        string `json:"tenantid"`
	ProjectID       string `json:"projectid"`
	SystemID        string `json:"systemid"`
	EnvironmentID   string `json:"environmentid"`
	ServiceID       string `json:"serviceid,omitempty"`
	COSRecordID     string `json:"cosrecordid"`
	COSReceivedTime string `json:"cosreceivedtime"`
}

// RejectedError is a row's own failure: publishing it again unchanged fails again.
type RejectedError struct {
	// A fixed code for the log, never a value.
	Reason string
}

func (e *RejectedError) Error() string { return "message rejected: " + e.Reason }

// message writes an event as it goes on the stream.
func (e event) message() (Message, error) {
	eventTime, ok := formatTime(e.EventTime)
	if !ok {
		return Message{}, &RejectedError{Reason: "invalid_event_time"}
	}
	receivedAt, ok := formatTime(e.ReceivedAt)
	if !ok {
		return Message{}, &RejectedError{Reason: "invalid_receipt_time"}
	}
	var out bytes.Buffer
	encoder := json.NewEncoder(&out)
	encoder.SetEscapeHTML(false)
	err := encoder.Encode(value{
		SpecVersion: "1.0", ID: e.EventID, Source: e.Source, Type: e.Type, Time: eventTime,
		CorrelationID: e.CorrelationID, CausationID: e.CausationID, Traceparent: e.Traceparent,
		TenantID: e.TenantID, ProjectID: e.ProjectID, SystemID: e.SystemID, EnvironmentID: e.EnvironmentID,
		ServiceID: e.ServiceID, COSRecordID: e.RecordID, COSReceivedTime: receivedAt,
	})
	if err != nil {
		return Message{}, &RejectedError{Reason: "not_encodable"}
	}
	return Message{
		RecordID: e.RecordID,
		// One business transaction stays on one partition. Consumers take the tenant from the value.
		Key:   []byte(e.TenantID + ":" + e.CorrelationID),
		Value: bytes.TrimSuffix(out.Bytes(), []byte("\n")),
	}, nil
}

// formatTime writes a stored time in UTC with its microseconds. The gateway stores only years 1 to 9999; any
// other time, or infinity, cannot be written as RFC 3339.
func formatTime(t pgtype.Timestamptz) (string, bool) {
	utc := t.Time.UTC()
	if !t.Valid || t.InfinityModifier != pgtype.Finite || utc.Year() < 1 || utc.Year() > 9999 {
		return "", false
	}
	return utc.Format("2006-01-02T15:04:05.000000Z"), true
}

// backoff doubles from its first wait to its longest.
type backoff struct{ first, longest, next time.Duration }

func (b *backoff) wait() time.Duration {
	wait := max(b.next, b.first)
	b.next = min(2*wait, b.longest)
	return wait
}

func (b *backoff) reset() { b.next = 0 }
