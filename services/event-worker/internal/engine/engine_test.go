package engine

import (
	"encoding/json"
	"fmt"
	"math/rand/v2"
	"os"
	"reflect"
	"slices"
	"strings"
	"testing"
	"time"
)

var t0 = time.Date(2026, 12, 26, 0, 0, 0, 0, time.UTC)

func at(seconds float64) time.Time { return t0.Add(time.Duration(seconds * float64(time.Second))) }

// The short names scenarios use for the sample shop's event types.
var eventTypes = map[string]string{
	"created":   "com.example.order.created",
	"captured":  "com.example.payment.captured",
	"completed": "com.example.order.completed",
	"failed":    "com.example.order.failed",
}

type scenario struct {
	Name      string `json:"name"`
	Contract  string `json:"contract"`
	Watermark float64
	Period    *struct {
		EffectiveAt    float64  `json:"effectiveAt"`
		Until          *float64 `json:"until"`
		FollowsVersion bool     `json:"followsVersion"`
	} `json:"period"`
	Events []struct {
		ID          string  `json:"id"`
		Type        string  `json:"type"`
		Time        float64 `json:"time"`
		Received    float64 `json:"received"`
		Key         any     `json:"key"`
		Correlation string  `json:"correlation"`
		Skew        bool    `json:"skew"`
	} `json:"events"`
	DeadLetters []struct {
		Environment string  `json:"environment"`
		Type        string  `json:"type"`
		Received    float64 `json:"received"`
	} `json:"deadLetters"`
	Expect []expected `json:"expect"`
}

type expected struct {
	Kind        string  `json:"kind"`
	Rule        string  `json:"rule"`
	Key         string  `json:"key"`
	Start       string  `json:"start"`
	Correlation string  `json:"correlation"`
	Results     [][]any `json:"results"`
	Due         *float64
}

func readJSON(t *testing.T, path string, into any) {
	t.Helper()
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(data, into); err != nil {
		t.Fatal(err)
	}
}

func contracts(t *testing.T) map[string]*Contract {
	var documents map[string]json.RawMessage
	readJSON(t, "testdata/contracts.json", &documents)
	out := map[string]*Contract{}
	for name, document := range documents {
		c, err := DecodeContract(document)
		if err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		out[name] = c
	}
	return out
}

func (s scenario) input(t *testing.T, all map[string]*Contract) Input {
	t.Helper()
	in := Input{Contract: all[s.Contract], Watermark: at(s.Watermark), Quiet: 100 * time.Second}
	if in.Contract == nil {
		t.Fatalf("no contract %q", s.Contract)
	}
	in.Period.EffectiveAt = at(-1000)
	if s.Period != nil {
		in.Period.EffectiveAt = at(s.Period.EffectiveAt)
		if s.Period.FollowsVersion {
			// A previous version with the same contract.
			in.Period.PreviousHorizon = in.Contract.Horizon(in.Quiet)
		}
		if s.Period.Until != nil {
			in.Period.Until = at(*s.Period.Until)
		}
	}
	for _, e := range s.Events {
		data := `{}`
		switch key := e.Key.(type) {
		case string:
			data = fmt.Sprintf(`{"orderId": %q}`, key)
		case map[string]any:
			// A number written exactly as the scenario gives it, such as 7.0.
			data = fmt.Sprintf(`{"orderId": %s}`, key["n"])
		}
		in.Events = append(in.Events, Event{
			RecordID: e.ID, Type: eventTypes[e.Type], EventTime: at(e.Time), ReceivedAt: at(e.Received),
			ClockSkew: e.Skew, CorrelationID: e.Correlation, Data: json.RawMessage(data),
		})
	}
	for _, d := range s.DeadLetters {
		in.DeadLetters = append(in.DeadLetters, DeadLetter{EnvironmentID: d.Environment, Type: eventTypes[d.Type],
			ReceivedAt: at(d.Received)})
	}
	return in
}

// describe gives an output in the scenarios' shape, so that a failure shows what differs.
func describe(out Output) []expected {
	var all []expected
	for _, instance := range out.Instances {
		e := expected{Kind: string(instance.Kind), Rule: instance.Rule, Key: instance.Key,
			Start: instance.StartRecord, Correlation: instance.Correlation, Results: [][]any{}}
		for _, r := range instance.Results {
			evidence := make([]any, len(r.Evidence))
			for i, id := range r.Evidence {
				evidence[i] = id
			}
			row := []any{r.Outcome, r.Reason, evidence}
			if r.EvidenceCount != len(r.Evidence) {
				row = append(row, float64(r.EvidenceCount))
			}
			e.Results = append(e.Results, row)
		}
		if !instance.Due.IsZero() {
			due := instance.Due.Sub(t0).Seconds()
			e.Due = &due
		}
		all = append(all, e)
	}
	return all
}

// sorted puts expectations in the engine's order: by rule, kind, key, start and correlation.
func sorted(all []expected) []expected {
	out := slices.Clone(all)
	slices.SortStableFunc(out, func(a, b expected) int {
		return strings.Compare(strings.Join([]string{a.Rule, a.Kind, a.Key, a.Start, a.Correlation}, "\x00"),
			strings.Join([]string{b.Rule, b.Kind, b.Key, b.Start, b.Correlation}, "\x00"))
	})
	return out
}

func normalize(t *testing.T, value any) any {
	t.Helper()
	data, err := json.Marshal(value)
	if err != nil {
		t.Fatal(err)
	}
	var out any
	if err := json.Unmarshal(data, &out); err != nil {
		t.Fatal(err)
	}
	return out
}

func loadScenarios(t *testing.T) []scenario {
	var all []scenario
	readJSON(t, "testdata/scenarios.json", &all)
	return all
}

func TestScenarios(t *testing.T) {
	all := contracts(t)
	for _, s := range loadScenarios(t) {
		t.Run(s.Name, func(t *testing.T) {
			got := normalize(t, describe(Evaluate(s.input(t, all))))
			want := normalize(t, sorted(s.Expect))
			// No instances at all, written as an empty list.
			if list, ok := want.([]any); want == nil || (ok && len(list) == 0) {
				want = nil
			}
			if !reflect.DeepEqual(got, want) {
				g, _ := json.Marshal(got)
				w, _ := json.Marshal(want)
				t.Errorf("\n got %s\nwant %s", g, w)
			}
		})
	}
}

// The order in which events are given, and repeats, change nothing.
func TestEveryOrderGivesTheSameOutput(t *testing.T) {
	all := contracts(t)
	random := rand.New(rand.NewPCG(1, 2))
	for _, s := range loadScenarios(t) {
		in := s.input(t, all)
		want := Evaluate(in)
		for run := range 30 {
			shuffled := in
			shuffled.Events = slices.Clone(in.Events)
			if run%3 == 0 {
				shuffled.Events = append(shuffled.Events, in.Events...)
			}
			random.Shuffle(len(shuffled.Events), func(i, j int) {
				shuffled.Events[i], shuffled.Events[j] = shuffled.Events[j], shuffled.Events[i]
			})
			if got := Evaluate(shuffled); !reflect.DeepEqual(got, want) {
				t.Fatalf("%s: run %d differs", s.Name, run)
			}
		}
	}
}

// Whenever the sweep runs, an earlier watermark gives a prefix of a later one's results: the evaluator only
// ever appends (ADR-0014, section 9). Dead letters are the one exception, which a replay resolves.
func TestAnEarlierWatermarkGivesAPrefix(t *testing.T) {
	all := contracts(t)
	for _, s := range loadScenarios(t) {
		in := s.input(t, all)
		final := Evaluate(in)
		byID := map[string]Instance{}
		for _, instance := range final.Instances {
			byID[identity(instance)] = instance
		}
		var moments []time.Time
		for _, e := range in.Events {
			moments = append(moments, e.ReceivedAt, e.ReceivedAt.Add(-time.Nanosecond))
		}
		for _, instance := range final.Instances {
			moments = append(moments, instance.Cutoff, instance.Cutoff.Add(-time.Nanosecond))
		}
		for _, moment := range moments {
			if moment.After(in.Watermark) {
				continue
			}
			earlier := in
			earlier.Watermark = moment
			for _, instance := range Evaluate(earlier).Instances {
				later, ok := byID[identity(instance)]
				if !ok {
					t.Errorf("%s at %v: instance %s disappears later", s.Name, moment.Sub(t0), identity(instance))
					continue
				}
				if len(instance.Results) > len(later.Results) || !slices.EqualFunc(instance.Results,
					later.Results[:len(instance.Results)], func(a, b Result) bool { return reflect.DeepEqual(a, b) }) {
					t.Errorf("%s at %v: %s is not a prefix of the later results", s.Name, moment.Sub(t0), identity(instance))
				}
			}
		}
	}
}

func identity(i Instance) string {
	return strings.Join([]string{string(i.Kind), i.Rule, i.Key, i.StartRecord, i.Correlation}, "|")
}
