// Package worker reads the event stream and keeps one summary of each correlation (ADR-0007, section 7). Delivery is
// at least once: a message's offset is committed only after its database transaction, and processed_events drops
// repeats, so the summary changes once.
package worker

import (
	"encoding/json/v2"
	"errors"
	"regexp"
	"time"

	"github.com/jackc/pgx/v5/pgtype"
)

// value is a message as the relay writes it: a CloudEvent without data. The relay has its own definition, because the
// two can run different versions; both are tested against packages/event-schema/fixtures/stream-messages.json. Members
// that are not listed are ignored, so that a newer relay can add some.
type value struct {
	SpecVersion   string `json:"specversion"`
	ID            string `json:"id"`
	Source        string `json:"source"`
	Type          string `json:"type"`
	Time          string `json:"time"`
	CorrelationID string `json:"correlationid"`
	CausationID   string `json:"causationid"`
	Traceparent   string `json:"traceparent"`
	TenantID      string `json:"tenantid"`
	ProjectID     string `json:"projectid"`
	SystemID      string `json:"systemid"`
	EnvironmentID string `json:"environmentid"`
	ServiceID     string `json:"serviceid"`
	RecordID      string `json:"cosrecordid"`
	ReceivedTime  string `json:"cosreceivedtime"`
}

// canonicalUUID is how PostgreSQL writes a UUID, and so how the relay does.
var canonicalUUID = regexp.MustCompile(`^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$`)

var errInvalidMessage = errors.New("not a message of the relay")

// parse reads what finding the stored event needs, and leaves the rest to compare. The JSON must have no repeated
// names and no invalid UTF-8, which json/v2 checks. The tenant comes from the value, never from the message's key.
func parse(raw []byte) (value, error) {
	var v value
	if err := json.Unmarshal(raw, &v); err != nil {
		return value{}, errInvalidMessage
	}
	if v.SpecVersion != "1.0" || !canonicalUUID.MatchString(v.TenantID) || !canonicalUUID.MatchString(v.RecordID) {
		return value{}, errInvalidMessage
	}
	return v, nil
}

// stored is an event's attributes as PostgreSQL holds them, all the worker may read.
type stored struct {
	RecordID, TenantID                 string
	ProjectID, SystemID, EnvironmentID string
	// Empty for none.
	ServiceID                string
	EventID, Source, Type    string
	EventTime, ReceivedAt    pgtype.Timestamptz
	CorrelationID            string
	CausationID, Traceparent string
}

// differences names the attributes in which a message disagrees with the stored event.
func (v value) differences(e stored) []string {
	var names []string
	for _, attribute := range []struct {
		name string
		same bool
	}{
		{"id", v.ID == e.EventID},
		{"source", v.Source == e.Source},
		{"type", v.Type == e.Type},
		{"time", sameTime(v.Time, e.EventTime)},
		{"correlationid", v.CorrelationID == e.CorrelationID},
		{"causationid", v.CausationID == e.CausationID},
		{"traceparent", v.Traceparent == e.Traceparent},
		{"tenantid", v.TenantID == e.TenantID},
		{"projectid", v.ProjectID == e.ProjectID},
		{"systemid", v.SystemID == e.SystemID},
		{"environmentid", v.EnvironmentID == e.EnvironmentID},
		{"serviceid", v.ServiceID == e.ServiceID},
		{"cosrecordid", v.RecordID == e.RecordID},
		{"cosreceivedtime", sameTime(v.ReceivedTime, e.ReceivedAt)},
	} {
		if !attribute.same {
			names = append(names, attribute.name)
		}
	}
	return names
}

// sameTime compares instants, not text, so that the relay may write a time another way.
func sameTime(text string, at pgtype.Timestamptz) bool {
	parsed, err := time.Parse(time.RFC3339Nano, text)
	return err == nil && at.Valid && at.InfinityModifier == pgtype.Finite && parsed.Equal(at.Time)
}
