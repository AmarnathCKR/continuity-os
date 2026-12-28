package engine

import (
	"fmt"
	"math/rand/v2"
	"reflect"
	"slices"
	"strings"
	"testing"
	"time"
)

// withWindow returns a copy of the count contract with another window.
func withWindow(t *testing.T, window time.Duration) *Contract {
	t.Helper()
	c := *contracts(t)["count"]
	c.Rules = slices.Clone(c.Rules)
	c.Rules[0].Window = window
	return &c
}

// checkProperties runs Evaluate in shuffled orders, with repeats, and at earlier watermarks, and fails if
// any of them disagrees with the final output: the promises Evaluate makes beyond the scenarios.
func checkProperties(t *testing.T, in Input) {
	t.Helper()
	want := Evaluate(in)
	random := rand.New(rand.NewPCG(3, 4))
	for run := range 10 {
		shuffled := in
		shuffled.Events = append(slices.Clone(in.Events), in.Events[:run%len(in.Events)]...)
		random.Shuffle(len(shuffled.Events), func(i, j int) {
			shuffled.Events[i], shuffled.Events[j] = shuffled.Events[j], shuffled.Events[i]
		})
		if got := Evaluate(shuffled); !reflect.DeepEqual(got, want) {
			t.Fatalf("run %d differs", run)
		}
	}
	byID := map[string]Instance{}
	for _, instance := range want.Instances {
		byID[identity(instance)] = instance
	}
	correlations := map[string]Correlation{}
	for _, c := range want.Correlations {
		correlations[c.ID] = c
	}
	var moments []time.Time
	for _, e := range in.Events {
		moments = append(moments, e.ReceivedAt, e.ReceivedAt.Add(-time.Nanosecond))
	}
	for _, instance := range want.Instances {
		moments = append(moments, instance.Cutoff, instance.Cutoff.Add(-time.Nanosecond))
	}
	if !in.Period.Until.IsZero() {
		moments = append(moments, in.Contract.DrainUntil(in.Period.Until, in.Quiet))
	}
	for _, moment := range moments {
		if moment.After(in.Watermark) {
			continue
		}
		earlier := in
		earlier.Watermark = moment
		out := Evaluate(earlier)
		for _, instance := range out.Instances {
			later, ok := byID[identity(instance)]
			if !ok || len(instance.Results) > len(later.Results) || !slices.EqualFunc(instance.Results,
				later.Results[:len(instance.Results)], func(a, b Result) bool { return reflect.DeepEqual(a, b) }) {
				t.Errorf("at %v: %s is not a prefix of the later results", moment.Sub(t0), identity(instance))
			}
		}
		for _, c := range out.Correlations {
			if later, ok := correlations[c.ID]; c.Due.IsZero() && (!ok || !later.Due.IsZero() || !later.Cutoff.Equal(c.Cutoff)) {
				t.Errorf("at %v: correlation %s was decided, and later is %+v", moment.Sub(t0), c.ID, later)
			}
		}
	}
}

// Every capture is judged by exactly one version: the old one while it drains, the new one after.
func judgedBy(t *testing.T, outputs map[string]Output) map[string][]string {
	t.Helper()
	judged := map[string][]string{}
	for name, out := range outputs {
		for _, instance := range out.Instances {
			for _, r := range instance.Results {
				for _, id := range r.Evidence {
					if !slices.Contains(judged[id], name) {
						judged[id] = append(judged[id], name)
					}
				}
			}
		}
	}
	return judged
}

func TestVersionsWithDifferentWindowsShareKeysWithoutGapsOrOverlaps(t *testing.T) {
	quiet := 100 * time.Second
	hour := float64(time.Hour / time.Second)
	for _, c := range []struct {
		name     string
		old, new time.Duration
	}{
		{"a long window followed by a short one", 24 * time.Hour, time.Hour},
		{"a short window followed by a long one", time.Hour, 24 * time.Hour},
	} {
		t.Run(c.name, func(t *testing.T) {
			old, current := withWindow(t, c.old), withWindow(t, c.new)
			effective := at(10 * hour)
			// One capture two hours before the change, two just after: a duplicate under either window.
			events := []Event{capture("before", 8*hour, "o-1"), capture("after-1", 10*hour+300, "o-1"),
				capture("after-2", 10*hour+360, "o-1")}
			oldIn := Input{Contract: old, Period: Period{EffectiveAt: at(0), Until: effective}, Events: events,
				Watermark: at(100 * hour), Quiet: quiet}
			newIn := Input{Contract: current, Period: Period{EffectiveAt: effective, PreviousHorizon: old.Horizon(quiet)},
				Events: events, Watermark: at(100 * hour), Quiet: quiet}
			outputs := map[string]Output{"old": Evaluate(oldIn), "new": Evaluate(newIn)}
			for id, names := range judgedBy(t, outputs) {
				if len(names) != 1 {
					t.Errorf("%s judged by %v", id, names)
				}
			}
			// The duplicate is reported once, by one version or the other, never twice and never not at all.
			fails := 0
			for _, out := range outputs {
				for _, instance := range out.Instances {
					for _, r := range instance.Results {
						if r.Outcome == Fail {
							fails++
						}
					}
				}
			}
			if fails != 1 {
				t.Errorf("%d fails: %+v", fails, outputs)
			}
			checkProperties(t, oldIn)
			checkProperties(t, newIn)
		})
	}
}

// A key the old version had in progress is the new version's after the old one's drain ends.
func TestAKeyStraddlingTheDrainIsJudgedByOneVersionAtATime(t *testing.T) {
	c := contracts(t)["count"]
	quiet := 100 * time.Second
	horizon := c.Horizon(quiet).Seconds()
	events := []Event{capture("before", 90, "o-1"), capture("late-1", 100+horizon+1, "o-1"),
		capture("late-2", 100+horizon+2, "o-1")}
	oldIn := Input{Contract: c, Period: Period{EffectiveAt: at(0), Until: at(100)}, Events: events,
		Watermark: at(5000), Quiet: quiet}
	newIn := Input{Contract: c, Period: Period{EffectiveAt: at(100), PreviousHorizon: c.Horizon(quiet)},
		Events: events, Watermark: at(5000), Quiet: quiet}
	oldOut, newOut := Evaluate(oldIn), Evaluate(newIn)
	judged := judgedBy(t, map[string]Output{"old": oldOut, "new": newOut})
	want := map[string][]string{"before": {"old"}, "late-1": {"new"}, "late-2": {"new"}}
	if !reflect.DeepEqual(judged, want) {
		t.Errorf("judged by %v", judged)
	}
	if got := newOut.Instances; len(got) != 1 || got[0].Results[0].Outcome != Fail {
		t.Errorf("the new version misses the duplicate: %+v", got)
	}
	checkProperties(t, oldIn)
	checkProperties(t, newIn)
}

func TestTheLimitsKeepTheirPromises(t *testing.T) {
	withLimits(t, 3, 2)
	all := contracts(t)
	var events []Event
	for i := range 6 {
		events = append(events, capture(fmt.Sprintf("e%d", i), float64(i*40), "o-1"))
	}
	for _, name := range []string{"many", "count", "sequence"} {
		checkProperties(t, Input{Contract: all[name], Period: Period{EffectiveAt: at(-1000)}, Events: events,
			Watermark: at(5000), Quiet: 100 * time.Second})
	}
}

// Event times that arrive in the reverse of receipt order put every insertion first.
func TestABusyKeyInReverseTimeOrderStaysFast(t *testing.T) {
	c := contracts(t)["many"]
	in := Input{Contract: c, Period: Period{EffectiveAt: at(-1000)}, Watermark: at(1_000_000), Quiet: 100 * time.Second}
	for i := range 10_000 {
		e := capture(fmt.Sprintf("e%05d", i), float64(i), "o-1")
		e.EventTime = at(float64(100_000 - i*5))
		in.Events = append(in.Events, e)
	}
	started := time.Now()
	Evaluate(in)
	if elapsed := time.Since(started); elapsed > 5*time.Second {
		t.Fatalf("took %v", elapsed)
	}
}

func TestEveryScenarioKeepsTheCorrelationPromise(t *testing.T) {
	all := contracts(t)
	for _, s := range loadScenarios(t) {
		if strings.Contains(s.Name, "dead letter") {
			continue
		}
		t.Run(s.Name, func(t *testing.T) { checkProperties(t, s.input(t, all)) })
	}
}

// With room for two events of a key, an end event beyond the limit is not looked at: on time, it leaves
// the start undecidable; late, it could have made the fail uncertain.
func TestEndEventsBeyondTheLimitAreNotIgnoredSilently(t *testing.T) {
	withLimits(t, 3, 2)
	c := contracts(t)["sequence"]
	event := func(id, kind string, eventTime, received float64) Event {
		e := capture(id, eventTime, "o-1")
		e.Type, e.ReceivedAt = eventTypes[kind], at(received)
		return e
	}
	for _, s := range []struct {
		name     string
		received float64
		want     []string
	}{
		{"on time", 2, []string{ReasonLimitReached}},
		{"late", 100, []string{"", ReasonLimitReached}},
	} {
		events := []Event{event("s1", "captured", 0, 0), event("x", "failed", 100, 1),
			event("e", "completed", 10, s.received)}
		in := Input{Contract: c, Period: Period{EffectiveAt: at(-1000)}, Events: events, Watermark: at(1000),
			Quiet: 100 * time.Second}
		for _, instance := range Evaluate(in).Instances {
			if instance.StartRecord != "s1" {
				continue
			}
			var reasons []string
			for _, r := range instance.Results {
				reasons = append(reasons, r.Reason)
			}
			if !reflect.DeepEqual(reasons, s.want) {
				t.Errorf("%s: %+v", s.name, instance.Results)
			}
		}
		checkProperties(t, in)
	}
}
