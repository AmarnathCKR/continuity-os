package engine

import (
	"bytes"
	"cmp"
	"encoding/json"
	"slices"
	"time"
)

// Event is a stored event of the version's target environment, as the evaluator reads it from
// event_inbox under its organization.
type Event struct {
	RecordID      string
	Type          string
	EventTime     time.Time
	ReceivedAt    time.Time
	ClockSkew     bool
	CorrelationID string
	Data          json.RawMessage
}

// DeadLetter is an event of the organization that the evaluator dead-lettered and that no replay has
// resolved yet (ADR-0014, section 1). Its data was never read; only its environment, type and receipt
// time are known.
type DeadLetter struct {
	EnvironmentID string
	Type          string
	ReceivedAt    time.Time
}

// Period is when a version owns new keys, instances and correlations: from its effective time until the
// next version's, if there is one (ADR-0014, section 3). Until is the zero time while it is current.
type Period struct {
	EffectiveAt time.Time
	Until       time.Time
	// The previous version's Horizon, or zero for a contract's first version. The previous version keeps
	// what was in progress when this one took effect, and drains until EffectiveAt plus this. A key or
	// correlation with an event in that horizon before EffectiveAt is therefore the previous version's
	// until its drain ends, and this version's after.
	PreviousHorizon time.Duration
}

// Input is everything one evaluation of a version needs.
type Input struct {
	Contract *Contract
	// The version's target environment. Dead letters of other environments are ignored.
	EnvironmentID string
	Period        Period
	// Events of the version's target environment, from Lookback before the version took effect. Events
	// received before it took effect only decide ownership and serve as end events for sequences; no
	// instance begins with them. Events received after the version's drain or after the watermark, or of
	// types it does not list, are ignored. The evaluator gives the events of what is still open, not the
	// version's whole history.
	Events      []Event
	DeadLetters []DeadLetter
	// The receipt time up to and including which every event of the organization has been processed or
	// dead-lettered. Nothing is decided at a cutoff later than it (ADR-0014, section 8).
	Watermark time.Time
	// EVALUATOR_CORRELATION_QUIET_SECONDS.
	Quiet time.Duration
}

// InstanceKind is what a result describes (ADR-0014, section 6).
type InstanceKind string

const (
	KeyInstance         InstanceKind = "key"
	StartInstance       InstanceKind = "start"
	CorrelationInstance InstanceKind = "correlation"
)

// Outcomes (ADR-0013 and specification section 9.3).
const (
	Pass          = "pass"
	Fail          = "fail"
	Indeterminate = "indeterminate"
	NotApplicable = "not_applicable"
)

// Reasons for indeterminate results.
const (
	ReasonClockUntrusted  = "CLOCK_UNTRUSTED"
	ReasonMissingKey      = "MISSING_KEY"
	ReasonLateEvidence    = "LATE_EVIDENCE"
	ReasonEventDeadLetter = "EVENT_DEAD_LETTERED"
	ReasonLimitReached    = "LIMIT_REACHED"
)

// MaxEvidence is how many record IDs a result lists; EvidenceCount gives the total (ADR-0014, section 11).
const MaxEvidence = 20

// How many events of one key a rule looks at, in receipt order (ADR-0014, section 5). They bound the work
// of one evaluation. Variables only so that tests can lower them.
var (
	maxAggregateEvents = 10_000
	maxSequenceEvents  = 1_000
)

// Instance is one thing a rule judges, with its results so far, oldest first. Each later result
// supersedes the one before it.
type Instance struct {
	Kind InstanceKind
	Rule string
	// The encoded key (KeyAt) for key and start instances. Hash it before storing it.
	Key string
	// The start event, for start instances.
	StartRecord string
	// The correlation, for correlation instances.
	Correlation string
	Cutoff      time.Time
	Results     []Result
	// Set while the decision at the cutoff is still to be made: the watermark must reach Due first.
	Due time.Time
}

// Result is one outcome and its evidence.
type Result struct {
	Outcome string
	Reason  string
	// Up to MaxEvidence record IDs, in event-time order.
	Evidence      []string
	EvidenceCount int
	// The correlation of the first evidence, or of the instance.
	Correlation string
}

// Correlation is one correlation the version owns, and when it closes. While Due is set it is not decided
// yet: the watermark has not reached its cutoff, or HeldByDeadLetter says an unresolved dead letter could
// change what the correlation holds, so it waits for the replay.
type Correlation struct {
	ID               string
	Cutoff           time.Time
	Due              time.Time
	HeldByDeadLetter bool
}

// Output is a version's instances and correlations, in a fixed order.
type Output struct {
	Instances    []Instance
	Correlations []Correlation
}

// Horizon is how long after its successor took effect a version keeps what it had in progress: its longest
// window or `within`, plus its allowed lateness, plus the quiet period (ADR-0014, section 3).
func (c *Contract) Horizon(quiet time.Duration) time.Duration {
	var longest time.Duration
	for _, rule := range c.Rules {
		longest = max(longest, rule.span())
	}
	return longest + c.AllowedLateness + quiet
}

// Lookback is how long before a version took effect the evaluator must give its events: the previous
// version's horizon, for ownership, and the longest `within` plus lateness, for end events.
func (in Input) Lookback() time.Duration {
	reach := in.Period.PreviousHorizon
	if in.Contract != nil {
		for _, rule := range in.Contract.Rules {
			if rule.Kind == TemporalSequence {
				reach = max(reach, rule.Within+in.Contract.AllowedLateness)
			}
		}
	}
	return reach
}

// Evaluate judges every rule of a version over its events. The same events, with the same receipt times,
// always give the same output, in any order and given any number of times. A later watermark only adds
// results after those an earlier one gave, apart from EVENT_DEAD_LETTERED, which a replay resolves.
func Evaluate(in Input) Output {
	if in.Contract == nil {
		return Output{}
	}
	c := in.Contract
	ev := &evaluation{in: in, lateness: c.AllowedLateness, keys: map[string]map[string]keyResult{},
		earliestLetter: map[string]time.Time{}}
	if !in.Period.Until.IsZero() {
		ev.drainEnd = c.DrainUntil(in.Period.Until, in.Quiet)
	}
	if in.Period.PreviousHorizon > 0 {
		ev.previousDrainEnd = in.Period.EffectiveAt.Add(in.Period.PreviousHorizon)
	}
	earliest := in.Period.EffectiveAt.Add(-in.Lookback())

	// Events in a fixed order whatever order they came in, so that of two with one record ID the same one
	// is kept. Each record counts once.
	all := slices.Clone(in.Events)
	slices.SortStableFunc(all, func(a, b Event) int {
		return cmp.Or(byReceipt(a, b), cmp.Compare(a.Type, b.Type), a.EventTime.Compare(b.EventTime),
			cmp.Compare(a.CorrelationID, b.CorrelationID), bytes.Compare(a.Data, b.Data))
	})
	seen := map[string]bool{}
	for _, e := range all {
		if seen[e.RecordID] || !c.EventSources[e.Type] || e.ReceivedAt.After(in.Watermark) ||
			e.ReceivedAt.Before(earliest) || (!ev.drainEnd.IsZero() && e.ReceivedAt.After(ev.drainEnd)) {
			continue
		}
		seen[e.RecordID] = true
		ev.events = append(ev.events, e)
	}
	ev.letters = slices.Clone(in.DeadLetters)
	slices.SortStableFunc(ev.letters, func(a, b DeadLetter) int { return a.ReceivedAt.Compare(b.ReceivedAt) })

	var out Output
	for _, rule := range c.Rules {
		switch rule.Kind {
		case AggregateCount:
			out.Instances = append(out.Instances, ev.aggregate(rule)...)
		case TemporalSequence:
			out.Instances = append(out.Instances, ev.sequence(rule)...)
		}
	}
	instances, correlations := ev.correlations()
	out.Instances = append(out.Instances, instances...)
	out.Correlations = correlations
	slices.SortFunc(out.Instances, func(a, b Instance) int {
		return cmp.Or(cmp.Compare(a.Rule, b.Rule), cmp.Compare(a.Kind, b.Kind), cmp.Compare(a.Key, b.Key),
			cmp.Compare(a.StartRecord, b.StartRecord), cmp.Compare(a.Correlation, b.Correlation))
	})
	return out
}

type keyResult struct {
	key string
	ok  bool
}

type evaluation struct {
	in               Input
	lateness         time.Duration
	drainEnd         time.Time
	previousDrainEnd time.Time
	// Every event the version looks at, in receipt order, from its lookback on.
	events  []Event
	letters []DeadLetter
	// Keys read once per event and path.
	keys map[string]map[string]keyResult
	// The first unresolved dead letter, from the effective time, for each kind of event a rule uses.
	earliestLetter map[string]time.Time
}

func byReceipt(a, b Event) int {
	return cmp.Or(a.ReceivedAt.Compare(b.ReceivedAt), cmp.Compare(a.RecordID, b.RecordID))
}

func byEventTime(a, b Event) int {
	return cmp.Or(a.EventTime.Compare(b.EventTime), cmp.Compare(a.RecordID, b.RecordID))
}

func (ev *evaluation) keyOf(e Event, path string) (string, bool) {
	byPath := ev.keys[e.RecordID]
	if byPath == nil {
		byPath = map[string]keyResult{}
		ev.keys[e.RecordID] = byPath
	}
	if found, ok := byPath[path]; ok {
		return found.key, found.ok
	}
	key, ok := KeyAt(e.Data, path)
	byPath[path] = keyResult{key, ok}
	return key, ok
}

// active reports whether a key or correlation had an event received in the horizon before change. Both
// versions at a change ask this with the old version's horizon, so they agree on every key.
func active(group []Event, change time.Time, horizon time.Duration) bool {
	return slices.ContainsFunc(group, func(e Event) bool {
		return e.ReceivedAt.Before(change) && !e.ReceivedAt.Before(change.Add(-horizon))
	})
}

// claim returns the events of a key or correlation that this version judges, given all of them in receipt
// order, or nil (ADR-0014, section 3). Each event is judged by exactly one version:
//
//   - one active in the previous version's horizon when this version took effect is the previous version's
//     until that version's drain ends, and this version's after it;
//   - otherwise it is this version's from its effective time, if its first event then came before the next
//     version took effect;
//   - and of a key this version has, what arrives after the next version took effect stays this version's
//     only if the key was active in this version's horizon then. The next version asks the same question.
func (ev *evaluation) claim(group []Event) []Event {
	period := ev.in.Period
	from := period.EffectiveAt
	if !ev.previousDrainEnd.IsZero() && active(group, period.EffectiveAt, period.PreviousHorizon) {
		from = ev.previousDrainEnd.Add(time.Nanosecond)
	}
	at, _ := slices.BinarySearchFunc(group, from, func(e Event, t time.Time) int { return e.ReceivedAt.Compare(t) })
	claimed := group[at:]
	if len(claimed) == 0 || (!period.Until.IsZero() && !claimed[0].ReceivedAt.Before(period.Until)) {
		return nil
	}
	if !period.Until.IsZero() && !active(group, period.Until, ev.in.Contract.Horizon(ev.in.Quiet)) {
		until, _ := slices.BinarySearchFunc(claimed, period.Until,
			func(e Event, t time.Time) int { return e.ReceivedAt.Compare(t) })
		claimed = claimed[:until]
	}
	return claimed
}

// cutoff is the first time t that is a receipt time plus span with no later receipt before t, over receipts
// in ascending order (ADR-0014, section 6). An event received exactly at t is on time, but does not move the
// cutoff. Missing events can only make a gap look longer, so a cutoff found before every event is known is
// never later than the true one. An old version decides by the end of its drain at the latest.
func (ev *evaluation) cutoff(events []Event, span time.Duration) time.Time {
	t := events[len(events)-1].ReceivedAt.Add(span)
	for i := range len(events) - 1 {
		if gap := events[i].ReceivedAt.Add(span); !events[i+1].ReceivedAt.Before(gap) {
			t = gap
			break
		}
	}
	if !ev.drainEnd.IsZero() && t.After(ev.drainEnd) {
		return ev.drainEnd
	}
	return t
}

func (in Input) decided(t time.Time) bool { return !t.After(in.Watermark) }

// deadLettered reports an unresolved dead letter of the version's environment, of a type uses accepts,
// received from the version's effective time up to until: any event the instance could include. The first
// such letter is found once per kind, so each instance costs one comparison.
func (ev *evaluation) deadLettered(kind string, uses func(string) bool, until time.Time) bool {
	first, known := ev.earliestLetter[kind]
	if !known {
		from, _ := slices.BinarySearchFunc(ev.letters, ev.in.Period.EffectiveAt,
			func(l DeadLetter, t time.Time) int { return l.ReceivedAt.Compare(t) })
		for _, letter := range ev.letters[from:] {
			if letter.EnvironmentID == ev.in.EnvironmentID && uses(letter.Type) {
				first = letter.ReceivedAt
				break
			}
		}
		ev.earliestLetter[kind] = first
	}
	return !first.IsZero() && !first.After(until)
}

func result(outcome, reason string, evidence []Event, correlation string) Result {
	sorted := slices.Clone(evidence)
	slices.SortFunc(sorted, byEventTime)
	ids := make([]string, 0, min(len(sorted), MaxEvidence))
	for _, e := range sorted[:min(len(sorted), MaxEvidence)] {
		ids = append(ids, e.RecordID)
	}
	if correlation == "" && len(sorted) > 0 {
		correlation = sorted[0].CorrelationID
	}
	return Result{Outcome: outcome, Reason: reason, Evidence: ids, EvidenceCount: len(sorted), Correlation: correlation}
}

// group returns the events of matching types with a key at path, grouped by key in receipt order.
func (ev *evaluation) group(path string, match func(string) bool) map[string][]Event {
	groups := map[string][]Event{}
	for _, e := range ev.events {
		if !match(e.Type) {
			continue
		}
		if key, ok := ev.keyOf(e, path); ok {
			groups[key] = append(groups[key], e)
		}
	}
	return groups
}

func sortedKeys[T any](m map[string]T) []string {
	keys := make([]string, 0, len(m))
	for key := range m {
		keys = append(keys, key)
	}
	slices.Sort(keys)
	return keys
}

// windows counts matching events in closed periods of `window`, by event time, as they are added. Before an
// addition nothing was broken, so a period that breaks the rule now contains the new event and exactly one
// more event than the rule allows. Only those starting at most that many events before it are checked, with
// one comparison each. The order is kept in small entries, so an insertion moves 16 bytes per event.
type windows struct {
	rule   Rule
	limit  int
	events []Event
	order  []entry
}

type entry struct {
	nanos int64
	index int32
}

func newWindows(rule Rule) *windows {
	limit := rule.Threshold
	if rule.Operator == "less_than" {
		limit = rule.Threshold - 1
	}
	return &windows{rule: rule, limit: limit}
}

func (w *windows) less(a, b entry) int {
	return cmp.Or(cmp.Compare(a.nanos, b.nanos), cmp.Compare(w.events[a.index].RecordID, w.events[b.index].RecordID))
}

// add returns the first period, by event time, that holds more than the rule allows and contains e, or nil.
func (w *windows) add(e Event) []Event {
	w.events = append(w.events, e)
	added := entry{e.EventTime.UnixNano(), int32(len(w.events) - 1)}
	at, _ := slices.BinarySearchFunc(w.order, added, w.less)
	w.order = slices.Insert(w.order, at, added)
	window := w.rule.Window.Nanoseconds()
	for s := max(0, at-w.limit); s <= at; s++ {
		end := s + w.limit
		if end < len(w.order) && end >= at && w.order[end].nanos-w.order[s].nanos <= window {
			out := make([]Event, 0, w.limit+1)
			for _, item := range w.order[s : end+1] {
				out = append(out, w.events[item.index])
			}
			return out
		}
	}
	return nil
}

func anySkew(events []Event) bool {
	return slices.ContainsFunc(events, func(e Event) bool { return e.ClockSkew })
}

// aggregate judges an aggregate_count rule: one instance per key (ADR-0014, section 7).
func (ev *evaluation) aggregate(rule Rule) []Instance {
	groups := ev.group(rule.GroupBy, func(t string) bool { return t == rule.EventType })
	var out []Instance
	for _, key := range sortedKeys(groups) {
		claimed := ev.claim(groups[key])
		if claimed == nil {
			continue
		}
		end := ev.cutoff(claimed, rule.Window+ev.lateness)
		// Events beyond the limit are not looked at. An on-time one leaves the key undecidable; a late one
		// could have made the result more severe.
		kept := claimed[:min(len(claimed), maxAggregateEvents)]
		beyond := claimed[len(kept):]
		limitedOnTime := len(beyond) > 0 && !beyond[0].ReceivedAt.After(end)
		var onTime, late []Event
		for _, e := range kept {
			if e.ReceivedAt.After(end) {
				late = append(late, e)
			} else {
				onTime = append(onTime, e)
			}
		}
		instance := Instance{Kind: KeyInstance, Rule: rule.ID, Key: key, Cutoff: end}
		counted := newWindows(rule)
		var proven []Event
		// The first window the events received so far prove: a count only grows, so it holds whatever else
		// arrives, it is known before the cutoff, and it does not change as more events arrive.
		for _, e := range onTime {
			if proven = counted.add(e); proven != nil {
				break
			}
		}
		switch {
		case proven != nil:
			instance.Results = []Result{result(Fail, "", proven, "")}
		case !ev.in.decided(end):
			instance.Due = end
		default:
			switch {
			case limitedOnTime:
				instance.Results = []Result{result(Indeterminate, ReasonLimitReached, onTime, "")}
			case ev.deadLettered("uses:"+rule.ID, rule.uses, end):
				instance.Results = []Result{result(Indeterminate, ReasonEventDeadLetter, onTime, "")}
			case anySkew(onTime):
				instance.Results = []Result{result(Indeterminate, ReasonClockUntrusted, onTime, "")}
			default:
				instance.Results = []Result{result(Pass, "", onTime, "")}
			}
			// Late events, one at a time in receipt order, can only make the result more severe. Nothing
			// follows a dead letter's or a limit's result, which say the evidence is incomplete.
			current := slices.Clone(onTime)
			final := func() bool {
				last := instance.Results[len(instance.Results)-1]
				return last.Outcome == Fail || last.Reason == ReasonEventDeadLetter || last.Reason == ReasonLimitReached
			}
			for _, e := range late {
				if final() {
					break
				}
				current = append(current, e)
				if window := counted.add(e); window != nil {
					instance.Results = append(instance.Results, result(Fail, ReasonLateEvidence, window, ""))
				} else if instance.Results[len(instance.Results)-1].Outcome == Pass && e.ClockSkew {
					instance.Results = append(instance.Results, result(Indeterminate, ReasonClockUntrusted, current, ""))
				}
			}
			if len(beyond) > 0 && !final() {
				instance.Results = append(instance.Results, result(Indeterminate, ReasonLimitReached, current, ""))
			}
		}
		out = append(out, instance)
	}
	return out
}

// sequence judges a temporal_sequence rule: one instance per start event with a key (ADR-0014, section 7).
func (ev *evaluation) sequence(rule Rule) []Instance {
	period := ev.in.Period
	groups := ev.group(ev.in.Contract.AggregateKey, func(t string) bool { return t == rule.StartType || rule.EndTypes[t] })
	var out []Instance
	for _, key := range sortedKeys(groups) {
		all := groups[key]
		// Events beyond the limit are not looked at: starts among them cannot be judged, and an end among
		// them could have met another start's deadline.
		kept := all[:min(len(all), maxSequenceEvents)]
		beyond := all[len(kept):]
		var ends []Event
		for _, e := range kept {
			if rule.EndTypes[e.Type] {
				ends = append(ends, e)
			}
		}
		slices.SortFunc(ends, byEventTime)
		for i, start := range all {
			if start.Type != rule.StartType || start.ReceivedAt.Before(period.EffectiveAt) ||
				(!period.Until.IsZero() && !start.ReceivedAt.Before(period.Until)) {
				continue
			}
			end := start.ReceivedAt.Add(rule.Within + ev.lateness)
			instance := Instance{Kind: StartInstance, Rule: rule.ID, Key: key, StartRecord: start.RecordID, Cutoff: end}
			evidence := []Event{start}
			if i >= len(kept) {
				instance.Results = []Result{result(Indeterminate, ReasonLimitReached, evidence, start.CorrelationID)}
				out = append(out, instance)
				continue
			}
			if start.ClockSkew {
				instance.Results = []Result{result(Indeterminate, ReasonClockUntrusted, evidence, start.CorrelationID)}
				out = append(out, instance)
				continue
			}
			// End events whose time is from the start's to `within` after it, found by binary search.
			from, _ := slices.BinarySearchFunc(ends, start.EventTime, func(e Event, t time.Time) int { return e.EventTime.Compare(t) })
			var good, skewed, late []Event
			for _, candidate := range ends[from:] {
				if candidate.EventTime.After(start.EventTime.Add(rule.Within)) {
					break
				}
				switch {
				case candidate.ReceivedAt.After(end):
					late = append(late, candidate)
				case candidate.ClockSkew:
					skewed = append(skewed, candidate)
				default:
					good = append(good, candidate)
				}
			}
			slices.SortFunc(good, byReceipt)
			slices.SortFunc(late, byReceipt)
			beyondOnTime := len(beyond) > 0 && !beyond[0].ReceivedAt.After(end)
			switch {
			case len(good) > 0:
				// It holds whatever else arrives, and before the cutoff. The first end event received is the
				// evidence, so that the result is the same whenever it is recorded.
				instance.Results = []Result{result(Pass, "", append(evidence, good[0]), start.CorrelationID)}
			case !ev.in.decided(end):
				instance.Due = end
			case beyondOnTime:
				instance.Results = []Result{result(Indeterminate, ReasonLimitReached, evidence, start.CorrelationID)}
			case ev.deadLettered("uses:"+rule.ID, rule.uses, end):
				instance.Results = []Result{result(Indeterminate, ReasonEventDeadLetter, evidence, start.CorrelationID)}
			case len(skewed) > 0:
				instance.Results = []Result{result(Indeterminate, ReasonClockUntrusted, append(evidence, skewed...),
					start.CorrelationID)}
			default:
				instance.Results = []Result{result(Fail, "", evidence, start.CorrelationID)}
				switch {
				case len(late) > 0:
					// The fail stays visible; the first late end event makes it uncertain (ADR-0014, section 9).
					instance.Results = append(instance.Results, result(Indeterminate, ReasonLateEvidence,
						append(evidence, late[0]), start.CorrelationID))
				case len(beyond) > 0:
					// A late end event may be among those not looked at.
					instance.Results = append(instance.Results, result(Indeterminate, ReasonLimitReached, evidence,
						start.CorrelationID))
				}
			}
			out = append(out, instance)
		}
	}
	return out
}

// correlations closes each correlation the version owns, and judges the rules that never started in it,
// or started only through events without a key (ADR-0014, section 7). A correlation whose events an
// unresolved dead letter could change waits for the replay: what it holds decides whether there is a result
// at all, so no result could be superseded correctly.
func (ev *evaluation) correlations() ([]Instance, []Correlation) {
	groups := map[string][]Event{}
	for _, e := range ev.events {
		groups[e.CorrelationID] = append(groups[e.CorrelationID], e)
	}
	listed := func(t string) bool { return ev.in.Contract.EventSources[t] }
	var instances []Instance
	var correlations []Correlation
	for _, id := range sortedKeys(groups) {
		group := ev.claim(groups[id])
		if group == nil {
			continue
		}
		end := ev.cutoff(group, ev.in.Quiet)
		state := Correlation{ID: id, Cutoff: end}
		switch {
		case !ev.in.decided(end):
			state.Due = end
		case ev.deadLettered("listed", listed, end):
			state.Due, state.HeldByDeadLetter = end, true
		}
		correlations = append(correlations, state)
		if !state.Due.IsZero() {
			continue
		}
		for _, rule := range ev.in.Contract.Rules {
			path := rule.GroupBy
			if rule.Kind == TemporalSequence {
				path = ev.in.Contract.AggregateKey
			}
			var keyless []Event
			keyedStart := false
			var lateStart *Event
			for _, e := range group {
				if !rule.concerns(e.Type) {
					continue
				}
				if e.ReceivedAt.After(end) {
					if lateStart == nil {
						lateStart = &e
					}
					continue
				}
				if _, ok := ev.keyOf(e, path); ok {
					keyedStart = true
				} else {
					keyless = append(keyless, e)
				}
			}
			instance := Instance{Kind: CorrelationInstance, Rule: rule.ID, Correlation: id, Cutoff: end}
			switch {
			case keyedStart:
				continue
			case len(keyless) > 0:
				instance.Results = []Result{result(Indeterminate, ReasonMissingKey, keyless, id)}
			default:
				instance.Results = []Result{result(NotApplicable, "", nil, id)}
				if lateStart != nil {
					instance.Results = append(instance.Results,
						result(Indeterminate, ReasonLateEvidence, []Event{*lateStart}, id))
				}
			}
			instances = append(instances, instance)
		}
	}
	return instances, correlations
}
