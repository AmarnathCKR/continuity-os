package engine

import (
	"encoding/json"
	"fmt"
	"strings"
	"testing"
	"time"
)

func capture(id string, seconds float64, key string) Event {
	return Event{RecordID: id, Type: eventTypes["captured"], EventTime: at(seconds), ReceivedAt: at(seconds),
		CorrelationID: "c-" + key, Data: json.RawMessage(fmt.Sprintf(`{"orderId": %q}`, key))}
}

// Two versions over the same events never judge the same key or correlation: a key belongs to the version
// that was current when its first event was received (ADR-0014, section 3).
func TestTwoVersionsNeverOwnTheSameKey(t *testing.T) {
	c := contracts(t)["count"]
	events := []Event{capture("a", 99, "o-1"), capture("b", 101, "o-1"), capture("c", 150, "o-2")}
	quiet := 100 * time.Second
	old := Evaluate(Input{Contract: c, Period: Period{EffectiveAt: at(0), Until: at(100)}, Events: events,
		Watermark: at(1000), Quiet: quiet})
	current := Evaluate(Input{Contract: c, Period: Period{EffectiveAt: at(100), PreviousHorizon: c.Horizon(quiet)},
		Events: events, Watermark: at(1000), Quiet: quiet})
	owners := map[string][]string{}
	for name, out := range map[string]Output{"old": old, "current": current} {
		for _, instance := range out.Instances {
			owners[identity(instance)] = append(owners[identity(instance)], name)
		}
		for _, correlation := range out.Correlations {
			owners["correlation|"+correlation.ID] = append(owners["correlation|"+correlation.ID], name)
		}
	}
	for id, names := range owners {
		if len(names) != 1 {
			t.Errorf("%s is judged by %v", id, names)
		}
	}
	// The old version sees both captures of o-1, two seconds apart, as the duplicate they are.
	if got := old.Instances; len(got) != 1 || got[0].Key != "s:o-1" || got[0].Results[0].Outcome != Fail {
		t.Errorf("old version: %+v", got)
	}
	if got := current.Instances; len(got) != 1 || got[0].Key != "s:o-2" {
		t.Errorf("current version: %+v", got)
	}
}

func withLimits(t *testing.T, aggregate, sequence int) {
	oldAggregate, oldSequence := maxAggregateEvents, maxSequenceEvents
	maxAggregateEvents, maxSequenceEvents = aggregate, sequence
	t.Cleanup(func() { maxAggregateEvents, maxSequenceEvents = oldAggregate, oldSequence })
}

func TestAKeyWithMoreEventsThanTheLimitCannotBeJudged(t *testing.T) {
	withLimits(t, 3, 2)
	all := contracts(t)
	many := Input{Contract: all["many"], Period: Period{EffectiveAt: at(-1000)}, Watermark: at(1000), Quiet: 100 * time.Second}
	for i := range 4 {
		many.Events = append(many.Events, capture(fmt.Sprintf("e%d", i), float64(i), "o-1"))
	}
	if got := Evaluate(many).Instances[0].Results; len(got) != 1 || got[0].Reason != ReasonLimitReached {
		t.Errorf("on-time events beyond the limit: %+v", got)
	}
	// Beyond the limit only after the cutoff: that late event is not looked at, and could have made the
	// result more severe, so the pass is superseded by LIMIT_REACHED.
	many.Events = many.Events[:3]
	many.Events = append(many.Events, capture("late", 500, "o-1"))
	if got := Evaluate(many).Instances[0].Results; len(got) != 2 || got[0].Outcome != Pass ||
		got[1].Reason != ReasonLimitReached {
		t.Errorf("late events beyond the limit: %+v", got)
	}
	// With room for two events of a key: the end event and the first start are looked at, the second start is
	// not, though the end event is within its reach.
	end := capture("end", 5, "o-1")
	end.Type, end.ReceivedAt = eventTypes["completed"], at(0)
	first, second := capture("s1", 0, "o-1"), capture("s2", 2, "o-1")
	first.ReceivedAt, second.ReceivedAt = at(1), at(2)
	sequence := Input{Contract: all["sequence"], Period: Period{EffectiveAt: at(-1000)}, Watermark: at(1000),
		Quiet: 100 * time.Second, Events: []Event{end, first, second}}
	got := map[string]Result{}
	for _, instance := range Evaluate(sequence).Instances {
		if instance.Kind == StartInstance {
			got[instance.StartRecord] = instance.Results[0]
		}
	}
	if got["s1"].Outcome != Pass || got["s2"].Reason != ReasonLimitReached {
		t.Errorf("sequence: %+v", got)
	}
}

// One busy key, which never breaks the rule and never closes, costs time in proportion to its events.
func TestABusyKeyStaysFast(t *testing.T) {
	c := contracts(t)["many"]
	in := Input{Contract: c, Period: Period{EffectiveAt: at(-1000)}, Watermark: at(1_000_000), Quiet: 100 * time.Second}
	for i := range 50_000 {
		// One capture every second, far beyond the limit: only the first 10,000 are looked at.
		in.Events = append(in.Events, capture(fmt.Sprintf("e%05d", i), float64(i), "o-1"))
	}
	started := time.Now()
	Evaluate(in)
	if elapsed := time.Since(started); elapsed > 5*time.Second {
		t.Fatalf("took %v", elapsed)
	}
}

// Data around the path is skipped, not built.
func TestKeysInLargeDataAreFoundQuickly(t *testing.T) {
	var wide strings.Builder
	wide.WriteString(`{`)
	for i := range 90_000 {
		fmt.Fprintf(&wide, `"k%d": {"x": [1, 2, 3]}, `, i)
	}
	wide.WriteString(`"orderId": "o-1"}`)
	deep := `{"a": {"padding": "` + strings.Repeat("x", 1<<20) + `", "b": {"id": 7}}}`
	started := time.Now()
	for range 5 {
		if key, ok := KeyAt(json.RawMessage(wide.String()), "data.orderId"); key != "s:o-1" || !ok {
			t.Fatalf("wide: %q %v", key, ok)
		}
		if key, ok := KeyAt(json.RawMessage(deep), "data.a.b.id"); key != "i:7" || !ok {
			t.Fatalf("deep: %q %v", key, ok)
		}
	}
	if elapsed := time.Since(started); elapsed > 5*time.Second {
		t.Fatalf("took %v", elapsed)
	}
}

func TestEvaluatingWithoutAContractGivesNothing(t *testing.T) {
	if out := Evaluate(Input{}); len(out.Instances) != 0 || len(out.Correlations) != 0 {
		t.Fatalf("%+v", out)
	}
}

// Of two events with one record ID, which cannot happen for stored events, the same one is kept whatever
// the order they come in.
func TestTwoEventsWithOneRecordIDGiveOneAnswer(t *testing.T) {
	c := contracts(t)["count"]
	first, second := capture("e1", 0, "o-1"), capture("e1", 0, "o-2")
	run := func(events ...Event) Output {
		return Evaluate(Input{Contract: c, Period: Period{EffectiveAt: at(-1000)}, Events: events,
			Watermark: at(1000), Quiet: 100 * time.Second})
	}
	if a, b := run(first, second), run(second, first); fmt.Sprint(a) != fmt.Sprint(b) {
		t.Fatalf("\n%v\n%v", a, b)
	}
}
