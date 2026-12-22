package worker

import (
	"context"
	"encoding/json"
	"errors"
	"maps"
	"os"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/AmarnathCKR/continuity-os/services/event-worker/internal/config"
	"github.com/AmarnathCKR/continuity-os/services/internal/platform/broker"
	"github.com/jackc/pgx/v5/pgtype"
)

func at(t time.Time) pgtype.Timestamptz { return pgtype.Timestamptz{Time: t, Valid: true} }

// attributes is an event as the relay writes it, which a test can change before encoding it.
func (e stored) attributes() map[string]any {
	const layout = "2006-01-02T15:04:05.000000Z"
	a := map[string]any{
		"specversion": "1.0", "id": e.EventID, "source": e.Source, "type": e.Type, "time": e.EventTime.Time.UTC().Format(layout),
		"correlationid": e.CorrelationID, "tenantid": e.TenantID, "projectid": e.ProjectID, "systemid": e.SystemID,
		"environmentid": e.EnvironmentID, "cosrecordid": e.RecordID, "cosreceivedtime": e.ReceivedAt.Time.UTC().Format(layout),
	}
	for name, value := range map[string]string{"causationid": e.CausationID, "traceparent": e.Traceparent, "serviceid": e.ServiceID} {
		if value != "" {
			a[name] = value
		}
	}
	return a
}

func encode(attributes map[string]any) []byte {
	raw, err := json.Marshal(attributes)
	if err != nil {
		panic(err)
	}
	return raw
}

// The relay is tested against the same file, so a message it writes is one this worker reads.
func TestMessagesMatchTheSharedFixture(t *testing.T) {
	raw, err := os.ReadFile("../../../../packages/event-schema/fixtures/stream-messages.json")
	if err != nil {
		t.Fatal(err)
	}
	var file struct {
		Cases []struct {
			Name   string
			Record struct {
				ID, TenantID, ProjectID, SystemID, EnvironmentID, ServiceID string
				EventID, Source, Type, CorrelationID, CausationID           string
				Traceparent                                                 string
				EventTime, ReceivedAt                                       time.Time
			}
			Value string
		}
	}
	if err := json.Unmarshal(raw, &file); err != nil {
		t.Fatal(err)
	}
	if len(file.Cases) < 5 {
		t.Fatalf("only %d cases", len(file.Cases))
	}
	for _, c := range file.Cases {
		r := c.Record
		e := stored{RecordID: r.ID, TenantID: r.TenantID, ProjectID: r.ProjectID, SystemID: r.SystemID,
			EnvironmentID: r.EnvironmentID, ServiceID: r.ServiceID, EventID: r.EventID, Source: r.Source, Type: r.Type,
			EventTime: at(r.EventTime), ReceivedAt: at(r.ReceivedAt), CorrelationID: r.CorrelationID,
			CausationID: r.CausationID, Traceparent: r.Traceparent}
		v, err := parse([]byte(c.Value))
		if err != nil {
			t.Errorf("%s: %v", c.Name, err)
			continue
		}
		if names := v.differences(e); len(names) > 0 || v.TenantID != r.TenantID || v.RecordID != r.ID {
			t.Errorf("%s: differs in %v", c.Name, names)
		}
	}
}

func sample() stored {
	id := func(n string) string { return "0197f1a0-0000-7000-8000-00000000000" + n }
	return stored{RecordID: id("1"), TenantID: id("2"), ProjectID: id("3"), SystemID: id("4"), EnvironmentID: id("5"),
		ServiceID: id("6"), EventID: "e-1", Source: "/checkout", Type: "order.created",
		EventTime:  at(time.Date(2026, 12, 22, 10, 0, 0, 1000, time.UTC)),
		ReceivedAt: at(time.Date(2026, 12, 22, 10, 0, 1, 0, time.UTC)), CorrelationID: "c-1", CausationID: "e-0",
		Traceparent: "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01"}
}

// Every attribute is compared, so none can be altered on the stream unnoticed.
func TestEveryAlteredAttributeIsNoticed(t *testing.T) {
	original := sample().attributes()
	for name := range original {
		if name == "specversion" {
			continue
		}
		for what, change := range map[string]func(map[string]any){
			"changed": func(a map[string]any) {
				switch name {
				case "time", "cosreceivedtime":
					a[name] = "2026-12-22T10:00:00.000002Z"
				default:
					a[name] = "0197f1a0-0000-7000-8000-00000000000f"
				}
			},
			"missing": func(a map[string]any) { delete(a, name) },
		} {
			altered := maps.Clone(original)
			change(altered)
			v, err := parse(encode(altered))
			if what == "missing" && (name == "tenantid" || name == "cosrecordid") {
				if err == nil {
					t.Errorf("a message without %s was read", name)
				}
				continue
			}
			if err != nil {
				t.Errorf("%s %s: %v", name, what, err)
				continue
			}
			if names := v.differences(sample()); !slices.Equal(names, []string{name}) {
				t.Errorf("%s %s: got %v", name, what, names)
			}
		}
	}
}

// Another way to write the same instant, and an attribute that a newer relay adds, are not differences.
func TestTheRelayMayChangeWithoutBreakingTheWorker(t *testing.T) {
	a := sample().attributes()
	a["time"], a["addedlater"] = "2026-12-22T15:30:00.000001+05:30", map[string]any{"x": 1}
	v, err := parse(encode(a))
	if err != nil {
		t.Fatal(err)
	}
	if names := v.differences(sample()); len(names) > 0 {
		t.Errorf("differs in %v", names)
	}
	// Infinity cannot be written, so no message can agree with it.
	e := sample()
	e.EventTime.InfinityModifier = pgtype.Infinity
	if names := v.differences(e); !slices.Equal(names, []string{"time"}) {
		t.Errorf("infinity: got %v", names)
	}
}

func TestWhatIsNotAMessageIsRefused(t *testing.T) {
	good := string(encode(sample().attributes()))
	if _, err := parse([]byte(good)); err != nil {
		t.Fatal(err)
	}
	tenant := `"tenantid":"` + sample().TenantID + `"`
	for name, raw := range map[string]string{
		"nothing": "", "null": "null", "a list": "[]", "text": "secret-text", "cut short": good[:len(good)-1],
		"more after it": good + "{}", "a repeated name": strings.Replace(good, tenant, tenant+","+tenant, 1),
		"a number as tenant":   strings.Replace(good, tenant, `"tenantid":7`, 1),
		"another letter case":  strings.Replace(good, `"tenantid"`, `"TenantID"`, 1),
		"an upper-case tenant": strings.Replace(good, tenant, strings.ToUpper(tenant), 1),
		"a tenant that is SQL": strings.Replace(good, sample().TenantID, "' OR true --", 1),
		"invalid UTF-8":        strings.Replace(good, "/checkout", "\xff", 1),
		"a lone surrogate":     strings.Replace(good, "/checkout", `\ud800`, 1),
		"another version":      strings.Replace(good, `"specversion":"1.0"`, `"specversion":"2.0"`, 1),
	} {
		if raw == good {
			t.Fatalf("%s: the test changes nothing", name)
		}
		if _, err := parse([]byte(raw)); err == nil || strings.Contains(err.Error(), "secret") {
			t.Errorf("%s: got %v", name, err)
		}
	}
}

// Brokers tell clients which addresses to use, so every connection is checked, not only the setting. The address is
// reserved for documentation, and nothing is sent to it.
func TestTheWorkerNeverLeavesThisMachine(t *testing.T) {
	cfg := config.Config{Brokers: []string{"192.0.2.1:9092"}, ClientID: "test", ConsumerGroup: "test", EventsTopic: "a", DeadLetterTopic: "b"}
	ctx, cancel := context.WithTimeout(context.Background(), 300*time.Millisecond)
	defer cancel()
	if _, err := OpenKafka(ctx, cfg, KafkaOptions{}); !errors.Is(err, broker.ErrRemote) {
		t.Errorf("reading: got %v", err)
	}
	// Dead letters go through a client of their own.
	s, err := newKafkaStream(cfg, KafkaOptions{})
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	s.remote.Store(false)
	ctx, cancel = context.WithTimeout(context.Background(), 300*time.Millisecond)
	defer cancel()
	if err := s.DeadLetter(ctx, nil, nil, nil); !errors.Is(err, broker.ErrRemote) {
		t.Errorf("a dead letter: got %v", err)
	}
}
