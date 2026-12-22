package relay

import (
	"context"
	"errors"
	"io"
	"net"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgtype"
	"github.com/twmb/franz-go/pkg/kerr"
)

func at(t time.Time) pgtype.Timestamptz { return pgtype.Timestamptz{Time: t, Valid: true} }

func sample() event {
	return event{
		RecordID: "record-1", TenantID: "tenant-1", ProjectID: "project-1", SystemID: "system-1", EnvironmentID: "environment-1",
		EventID: "e-1", Source: "/checkout", Type: "order.created",
		EventTime:  at(time.Date(2026, 12, 22, 15, 30, 0, 1000, time.FixedZone("", 5*3600+1800))),
		ReceivedAt: at(time.Date(2026, 12, 22, 10, 0, 1, 500_000_000, time.UTC)), CorrelationID: "c-<1>&\u2028",
	}
}

func TestAMessageIsACloudEventWithoutData(t *testing.T) {
	m, err := sample().message()
	if err != nil {
		t.Fatal(err)
	}
	if string(m.Key) != "tenant-1:c-<1>&\u2028" || m.RecordID != "record-1" {
		t.Errorf("key %s, record %s", m.Key, m.RecordID)
	}
	// Optional attributes are left out, and the time is UTC with its microsecond.
	want := `{"specversion":"1.0","id":"e-1","source":"/checkout","type":"order.created",` +
		`"time":"2026-12-22T10:00:00.000001Z","correlationid":"c-<1>&\u2028",` +
		`"tenantid":"tenant-1","projectid":"project-1","systemid":"system-1","environmentid":"environment-1",` +
		`"cosrecordid":"record-1","cosreceivedtime":"2026-12-22T10:00:01.500000Z"}`
	if string(m.Value) != want {
		t.Errorf("got  %s\nwant %s", m.Value, want)
	}

	e := sample()
	e.CausationID, e.Traceparent, e.ServiceID = "e-0", "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01", "service-1"
	m, _ = e.message()
	want = `{"specversion":"1.0","id":"e-1","source":"/checkout","type":"order.created",` +
		`"time":"2026-12-22T10:00:00.000001Z","correlationid":"c-<1>&\u2028","causationid":"e-0",` +
		`"traceparent":"00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01",` +
		`"tenantid":"tenant-1","projectid":"project-1","systemid":"system-1","environmentid":"environment-1",` +
		`"serviceid":"service-1","cosrecordid":"record-1","cosreceivedtime":"2026-12-22T10:00:01.500000Z"}`
	if string(m.Value) != want {
		t.Errorf("got  %s\nwant %s", m.Value, want)
	}
}

func TestATimeThatCannotBeWrittenIsTheRowsOwnFailure(t *testing.T) {
	for name, value := range map[string]pgtype.Timestamptz{
		"infinity": {Valid: true, InfinityModifier: pgtype.Infinity}, "null": {},
		"before year 1":   at(time.Date(0, 12, 31, 0, 0, 0, 0, time.UTC)),
		"after year 9999": at(time.Date(10000, 1, 1, 0, 0, 0, 0, time.UTC)),
		// Year 1 in its own zone.
		"year 0 in UTC": at(time.Date(1, 1, 1, 0, 0, 0, 0, time.FixedZone("", 3600))),
	} {
		e := sample()
		e.EventTime = value
		_, err := e.message()
		var rejected *RejectedError
		if !errors.As(err, &rejected) || rejected.Reason != "invalid_event_time" {
			t.Errorf("%s: got %v", name, err)
		}
	}
}

// A row is blamed only for what is wrong with the message itself. Anything else is an outage, which must never
// park a row.
func TestOnlyAMessagesOwnFailuresCountAgainstIt(t *testing.T) {
	for _, own := range []*kerr.Error{kerr.MessageTooLarge, kerr.RecordListTooLarge, kerr.InvalidRecord} {
		var rejected *RejectedError
		if err := classify(own); !errors.As(err, &rejected) || rejected.Reason != own.Message {
			t.Errorf("%s: got %v", own.Message, err)
		}
	}
	if classify(nil) != nil {
		t.Error("a confirmation is not an error")
	}
	for err, want := range map[error]string{
		kerr.UnknownTopicOrPartition: "UNKNOWN_TOPIC_OR_PARTITION", kerr.NotEnoughReplicas: "NOT_ENOUGH_REPLICAS",
		kerr.TopicAuthorizationFailed: "TOPIC_AUTHORIZATION_FAILED", kerr.CorruptMessage: "CORRUPT_MESSAGE",
		// The clocks of this machine and the broker differ, which says nothing about the row.
		kerr.InvalidTimestamp: "INVALID_TIMESTAMP",
		errUnconfirmed:        "timed out", context.DeadlineExceeded: "timed out",
		io.ErrUnexpectedEOF: "no connection", errors.New("dial tcp secret-host"): "no connection",
	} {
		classified := classify(err)
		var rejected *RejectedError
		if classified == nil || errors.As(classified, &rejected) || describe(classified) != want {
			t.Errorf("%v: got %v, described as %q", err, classified, describe(classified))
		}
	}
}

func TestBackoffDoublesToItsLimitAndResets(t *testing.T) {
	b := backoff{first: 500, longest: 3000}
	for _, want := range []time.Duration{500, 1000, 2000, 3000, 3000} {
		if got := b.wait(); got != want {
			t.Fatalf("got %d, want %d", got, want)
		}
	}
	b.reset()
	if got := b.wait(); got != 500 {
		t.Fatalf("got %d after a reset", got)
	}
}

// Brokers tell the client which addresses to use, so every connection is checked, not only the setting. The
// address is reserved for documentation, and nothing is sent to it.
func TestNoConnectionLeavesThisMachine(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	var refused atomic.Bool
	dial := loopbackDialer(&refused)
	for _, address := range []string{"192.0.2.1:9092", "[2001:db8::1]:9092"} {
		if _, err := dial(ctx, "tcp", address); !errors.Is(err, errRemoteBroker) {
			t.Errorf("%s: got %v", address, err)
		}
	}
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	_, port, _ := net.SplitHostPort(listener.Addr().String())
	for _, host := range []string{"127.0.0.1", "localhost"} {
		conn, err := dial(ctx, "tcp", net.JoinHostPort(host, port))
		if err != nil {
			t.Errorf("%s: %v", host, err)
			continue
		}
		_ = conn.Close()
	}

	// The publisher uses it, and its messages stay unconfirmed, which is an outage: no row is parked or deleted.
	p, err := NewKafkaPublisher([]string{"192.0.2.1:9092"}, "test", "test", nil)
	if err != nil {
		t.Fatal(err)
	}
	defer p.Close()
	short, stop := context.WithTimeout(context.Background(), 300*time.Millisecond)
	defer stop()
	for _, err := range p.Publish(short, []Message{{RecordID: "1", Value: []byte("{}")}, {RecordID: "2", Value: []byte("{}")}}) {
		if !errors.Is(err, errRemoteBroker) || describe(err) != "the broker is not on this machine" {
			t.Errorf("got %v", err)
		}
	}
}
