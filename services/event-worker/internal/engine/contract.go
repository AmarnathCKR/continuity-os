// Package engine decides contract outcomes from stored events (ADR-0014, sections 2 to 11). It has no
// database and no Kafka: given a contract version, its events, any unresolved dead letters and the
// organization's watermark, it returns every instance with its whole history of results. That history
// depends only on the events and their receipt times, never on the order in which they were given.
package engine

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"slices"
	"time"
)

var idPattern = regexp.MustCompile(`^[a-z0-9]+(-[a-z0-9]+)*$`)

// Contract is a version's normalized document (ADR-0013, section 4), as the control API stored it and
// packages/contract-schema/schemas/contract-normalized.v1alpha1.json describes it. Only what evaluation
// needs is kept; everything else is checked to be present and of the right shape, and then ignored.
type Contract struct {
	EventSources    map[string]bool
	AggregateKey    string
	AllowedLateness time.Duration
	Rules           []Rule
}

// Rule is one invariant: an aggregate_count or a temporal_sequence.
type Rule struct {
	ID       string
	Severity string
	Kind     RuleKind

	// aggregate_count
	EventType string
	GroupBy   string
	// Operator is less_than_or_equal or less_than.
	Operator  string
	Threshold int
	Window    time.Duration

	// temporal_sequence
	StartType string
	EndTypes  map[string]bool
	Within    time.Duration
}

// RuleKind names the two rule types of this release (ADR-0013, section 3).
type RuleKind string

const (
	AggregateCount   RuleKind = "aggregate_count"
	TemporalSequence RuleKind = "temporal_sequence"
)

type normalized struct {
	APIVersion string          `json:"apiVersion"`
	Kind       string          `json:"kind"`
	Metadata   json.RawMessage `json:"metadata"`
	Spec       struct {
		Target       json.RawMessage `json:"target"`
		EventSources []struct {
			Type string `json:"type"`
		} `json:"eventSources"`
		Correlation struct {
			PrimaryKey        string `json:"primaryKey"`
			AggregateKey      string `json:"aggregateKey"`
			AllowedLatenessMs int64  `json:"allowedLatenessMs"`
		} `json:"correlation"`
		Objectives json.RawMessage `json:"objectives"`
		Invariants []struct {
			ID          string `json:"id"`
			Description string `json:"description"`
			Severity    string `json:"severity"`
			Evaluation  struct {
				Type       string `json:"type"`
				EventType  string `json:"eventType"`
				GroupBy    string `json:"groupBy"`
				Operator   string `json:"operator"`
				Threshold  *int   `json:"threshold"`
				WindowMs   int64  `json:"windowMs"`
				StartsWhen *struct {
					EventType string `json:"eventType"`
				} `json:"startsWhen"`
				MustReachOneOf []string `json:"mustReachOneOf"`
				WithinMs       int64    `json:"withinMs"`
			} `json:"evaluation"`
		} `json:"invariants"`
		Recovery json.RawMessage `json:"recovery"`
	} `json:"spec"`
}

// ErrInvalidContract means the stored document is not a normalized contract of this release. The control
// API stores only documents that validate, so this is a fault, not a producer's mistake.
var ErrInvalidContract = errors.New("not a normalized continuityos.io/v1alpha1 contract")

// The exact member names of each object in a normalized document. Go's decoder matches names regardless of
// case and keeps the last of two spellings, so names are checked separately, exactly.
var members = map[string][]string{
	"":            {"apiVersion", "kind", "metadata", "spec"},
	"metadata":    {"name", "displayName", "version", "owner", "labels"},
	"spec":        {"target", "eventSources", "correlation", "objectives", "invariants", "recovery"},
	"target":      {"project", "system", "environment", "process"},
	"eventSource": {"type"},
	"correlation": {"primaryKey", "aggregateKey", "allowedLatenessMs"},
	"objectives":  {"completionWithinMs", "maxDuplicatePayments", "maxInventoryOversell", "acknowledgedEventLoss"},
	"invariant":   {"id", "description", "severity", "evaluation"},
	"evaluation": {"type", "eventType", "groupBy", "operator", "threshold", "windowMs", "startsWhen",
		"mustReachOneOf", "withinMs"},
	"startsWhen": {"eventType"},
	"recovery":   {"mode", "requireHumanApproval", "policyRef", "maxConcurrentRuns"},
}

// required lists members that must be present, beyond what decoding into typed fields can tell.
var required = map[string][]string{
	"":         {"apiVersion", "kind", "metadata", "spec"},
	"metadata": {"name", "version", "owner", "labels"},
	"spec":     {"target", "eventSources", "correlation", "objectives", "invariants", "recovery"},
	"recovery": {"mode", "requireHumanApproval", "maxConcurrentRuns"},
}

// checkMembers checks that an object has only the exact member names allowed for its kind, and the ones
// required, then checks the objects it holds.
func checkMembers(raw json.RawMessage, kind string) error {
	var object map[string]json.RawMessage
	if err := json.Unmarshal(raw, &object); err != nil || object == nil {
		return fmt.Errorf("%w: %s is not an object", ErrInvalidContract, kind)
	}
	for name := range object {
		if !slices.Contains(members[kind], name) {
			return fmt.Errorf("%w: unknown member %q", ErrInvalidContract, name)
		}
	}
	for _, name := range required[kind] {
		if _, ok := object[name]; !ok {
			return fmt.Errorf("%w: %s lacks %s", ErrInvalidContract, kind, name)
		}
	}
	nested := map[string]string{
		"metadata": "metadata", "spec": "spec", "target": "target", "correlation": "correlation",
		"objectives": "objectives", "recovery": "recovery", "evaluation": "evaluation", "startsWhen": "startsWhen",
	}
	for name, value := range object {
		if child, ok := nested[name]; ok {
			if err := checkMembers(value, child); err != nil {
				return err
			}
		}
		if list := map[string]string{"eventSources": "eventSource", "invariants": "invariant"}[name]; list != "" {
			var items []json.RawMessage
			if err := json.Unmarshal(value, &items); err != nil {
				return fmt.Errorf("%w: %s is not a list", ErrInvalidContract, name)
			}
			for _, item := range items {
				if err := checkMembers(item, list); err != nil {
					return err
				}
			}
		}
	}
	return nil
}

// DecodeContract reads a version's normalized document. Unknown or misspelt members are refused, so that a
// document of a later format is never half understood.
func DecodeContract(document []byte) (*Contract, error) {
	if err := checkMembers(document, ""); err != nil {
		return nil, err
	}
	decoder := json.NewDecoder(bytes.NewReader(document))
	decoder.DisallowUnknownFields()
	var n normalized
	if err := decoder.Decode(&n); err != nil {
		return nil, fmt.Errorf("%w: %v", ErrInvalidContract, err)
	}
	if decoder.More() {
		return nil, fmt.Errorf("%w: more than one document", ErrInvalidContract)
	}
	invalid := func(what string) error { return fmt.Errorf("%w: %s", ErrInvalidContract, what) }
	if n.APIVersion != "continuityos.io/v1alpha1" || n.Kind != "BusinessContinuityContract" {
		return nil, invalid("apiVersion or kind")
	}
	if n.Spec.Correlation.PrimaryKey != "correlationid" || !validPath(n.Spec.Correlation.AggregateKey) {
		return nil, invalid("correlation")
	}
	if n.Spec.Correlation.AllowedLatenessMs < 10_000 || n.Spec.Correlation.AllowedLatenessMs > 600_000 {
		return nil, invalid("allowedLatenessMs")
	}
	c := &Contract{
		EventSources:    map[string]bool{},
		AggregateKey:    n.Spec.Correlation.AggregateKey,
		AllowedLateness: time.Duration(n.Spec.Correlation.AllowedLatenessMs) * time.Millisecond,
	}
	for _, source := range n.Spec.EventSources {
		c.EventSources[source.Type] = true
	}
	if len(c.EventSources) == 0 || len(n.Spec.Invariants) == 0 {
		return nil, invalid("eventSources or invariants")
	}
	duration := func(ms int64) (time.Duration, bool) {
		return time.Duration(ms) * time.Millisecond, ms >= 1_000 && ms <= 86_400_000
	}
	ids := map[string]bool{}
	for _, invariant := range n.Spec.Invariants {
		e := invariant.Evaluation
		rule := Rule{ID: invariant.ID, Severity: invariant.Severity, Kind: RuleKind(e.Type)}
		if ids[rule.ID] || !idPattern.MatchString(rule.ID) ||
			!slices.Contains([]string{"critical", "high", "medium", "low"}, rule.Severity) {
			return nil, invalid("invariant ID or severity")
		}
		ids[rule.ID] = true
		switch rule.Kind {
		case AggregateCount:
			window, ok := duration(e.WindowMs)
			if !ok || e.Threshold == nil || *e.Threshold < 0 || *e.Threshold > 1_000 || !validPath(e.GroupBy) ||
				!c.EventSources[e.EventType] || (e.Operator != "less_than_or_equal" && e.Operator != "less_than") ||
				(e.Operator == "less_than" && *e.Threshold == 0) {
				return nil, invalid("aggregate_count rule " + invariant.ID)
			}
			rule.EventType, rule.GroupBy, rule.Operator, rule.Threshold, rule.Window =
				e.EventType, e.GroupBy, e.Operator, *e.Threshold, window
		case TemporalSequence:
			within, ok := duration(e.WithinMs)
			if !ok || e.StartsWhen == nil || !c.EventSources[e.StartsWhen.EventType] || len(e.MustReachOneOf) == 0 {
				return nil, invalid("temporal_sequence rule " + invariant.ID)
			}
			rule.StartType, rule.Within, rule.EndTypes = e.StartsWhen.EventType, within, map[string]bool{}
			for _, end := range e.MustReachOneOf {
				if !c.EventSources[end] || end == rule.StartType {
					return nil, invalid("temporal_sequence rule " + invariant.ID)
				}
				rule.EndTypes[end] = true
			}
		default:
			return nil, invalid("rule type of " + invariant.ID)
		}
		c.Rules = append(c.Rules, rule)
	}
	return c, nil
}

// span is how long after an event's receipt it can still matter to the rule: its window or `within`.
func (r Rule) span() time.Duration {
	if r.Kind == AggregateCount {
		return r.Window
	}
	return r.Within
}

// concerns reports whether an event of this type starts the rule in a correlation (ADR-0014, section 7).
func (r Rule) concerns(eventType string) bool {
	if r.Kind == AggregateCount {
		return r.EventType == eventType
	}
	return r.StartType == eventType
}

// uses reports whether the rule names an event of this type at all, as start, end or match.
func (r Rule) uses(eventType string) bool {
	return r.concerns(eventType) || r.EndTypes[eventType]
}

// DrainUntil is when a version stops evaluating anything, given when the next version took effect: its
// longest window or `within`, plus its allowed lateness, plus the quiet period (ADR-0014, section 3).
func (c *Contract) DrainUntil(next time.Time, quiet time.Duration) time.Time {
	var longest time.Duration
	for _, rule := range c.Rules {
		longest = max(longest, rule.span())
	}
	return next.Add(longest + c.AllowedLateness + quiet)
}
