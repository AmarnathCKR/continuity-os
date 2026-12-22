package envelope

// Validates an ingestion request body against ADR-0006, as validate.ts does. Checks run in a fixed order,
// and the first failure decides the code:
//   1. the element is an object (INVALID_EVENT);
//   2. its size (EVENT_TOO_LARGE), measured before anything is built for it;
//   3. the JSON rules, at the first offending value in document order (INVALID_JSON);
//   4. the attributes: specversion, id, source, type, time, correlationid, data or payload,
//      datacontenttype, subject, dataschema, causationid, traceparent, tracestate, sequence, the four
//      scope attributes, serviceid;
//   5. extensions, in document order.

import (
	"bytes"
	"errors"
	"fmt"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"
)

// Code is a rejection code (ADR-0006, section 7).
type Code string

// Rejection codes.
const (
	InvalidEvent           Code = "INVALID_EVENT"
	MissingAttribute       Code = "MISSING_ATTRIBUTE"
	InvalidAttribute       Code = "INVALID_ATTRIBUTE"
	UnsupportedSpecVersion Code = "UNSUPPORTED_SPECVERSION"
	AmbiguousData          Code = "AMBIGUOUS_DATA"
	UnsupportedData        Code = "UNSUPPORTED_DATA"
	InvalidExtension       Code = "INVALID_EXTENSION"
	InvalidJSON            Code = "INVALID_JSON"
	EventTooLarge          Code = "EVENT_TOO_LARGE"
	EventTimeInFuture      Code = "EVENT_TIME_IN_FUTURE"
	ScopeMismatch          Code = "SCOPE_MISMATCH"
	UnknownService         Code = "UNKNOWN_SERVICE"
	EventIDConflict        Code = "EVENT_ID_CONFLICT"
)

// Scope is the scope of the agent credential that sent the request (ADR-0008).
type Scope struct {
	TenantID, ProjectID, SystemID, EnvironmentID string
	// The credential's service; empty if it is not scoped to one.
	ServiceID string
	// Services linked to the credential's environment.
	LinkedServiceIDs []string
}

// Limits are INGEST_MAX_EVENT_BYTES, INGEST_MAX_BATCH_EVENTS, INGEST_MAX_BATCH_BYTES and
// INGEST_ALLOWED_CLOCK_SKEW_SECONDS.
type Limits struct {
	MaxEventBytes           int
	MaxBatchEvents          int
	MaxBatchBytes           int
	AllowedClockSkewSeconds int
}

// DefaultLimits are the defaults of those settings.
var DefaultLimits = Limits{
	MaxEventBytes:           262_144,
	MaxBatchEvents:          100,
	MaxBatchBytes:           1_048_576,
	AllowedClockSkewSeconds: 300,
}

// Input is what validation needs besides the body.
type Input struct {
	Scope Scope
	// When the gateway received the request.
	ReceivedAt time.Time
	Limits     Limits
}

// Event is what the gateway stores for a valid event, apart from the event itself.
type Event struct {
	ID, Source, Type string
	// time in UTC to the microsecond, and as text. The producer's text stays in the stored event.
	Time      time.Time
	TimeText  string
	ClockSkew bool
	// Empty if the event has none.
	Sequence string
	// The event's service, or else the credential's; empty for none.
	ServiceID     string
	CorrelationID string
	// Empty if the event has none.
	CausationID, Traceparent string
	// RFC 8785 serialization of the normalized event, keeping number literals as written.
	Canonical []byte
	// Lowercase hex SHA-256 of Canonical.
	ContentHash string
	// What is stored: data, and the normalized attributes without data but with the credential's scope
	// (ADR-0006, section 4). Both serialized as Canonical is.
	Data, Attributes []byte
}

// Status is an event's outcome.
type Status string

// Event statuses.
const (
	Valid     Status = "valid"
	Duplicate Status = "duplicate"
	Rejected  Status = "rejected"
)

// Result is one event's outcome, in request order.
type Result struct {
	Index  int
	Status Status
	// The event's own bytes in the body.
	Size int
	// For a valid event.
	Event *Event
	// The event's id: set for a duplicate, and for a rejection once the JSON rules passed and id is valid.
	EventID    string
	HasEventID bool
	// For a duplicate: the earlier event in the same request with the same identity and content.
	DuplicateOf int
	// For a rejection: the code, and a JSON Pointer to the attribute at fault, relative to the event.
	Code Code
	Path string
}

// RequestError is a whole-request failure.
type RequestError struct {
	// 400 or 413.
	Status int
	// INVALID_REQUEST or PAYLOAD_TOO_LARGE.
	Code    string
	Message string
}

func (e *RequestError) Error() string { return e.Code + ": " + e.Message }

func invalidRequest(message string) *RequestError {
	return &RequestError{Status: 400, Code: "INVALID_REQUEST", Message: message}
}

// ErrInvalidInput reports a scope that is not made of canonical UUIDs, a limit that is not a positive
// integer or is too large to be meant, or a zero receipt time. They are configuration mistakes, not
// producer input, so validation stops rather than judge events against them.
var ErrInvalidInput = errors.New("envelope: invalid validation input")

// Upper bounds on the limits. They keep byte offsets within int32 and the skew arithmetic within int64.
const (
	maxLimitBytes       = 1 << 30
	maxLimitEvents      = 100_000
	maxLimitSkewSeconds = 7 * 24 * 3600
)

const (
	maxDepth = 32
	// Containers at depth 33 are kept, so the first one can be reported; deeper ones are not.
	treeDepth     = maxDepth + 1
	maxExtensions = 10
	int32Max      = 2_147_483_647
	// 24 hours, in microseconds.
	maxFutureMicros int64 = 24 * 3600 * 1_000_000
)

var scopeAttributes = []string{"tenantid", "projectid", "systemid", "environmentid"}

var knownAttributes = map[string]bool{
	"specversion": true, "id": true, "source": true, "type": true, "time": true, "correlationid": true,
	"data": true, "payload": true, "data_base64": true, "datacontenttype": true, "subject": true,
	"dataschema": true, "causationid": true, "traceparent": true, "tracestate": true, "sequence": true,
	"tenantid": true, "projectid": true, "systemid": true, "environmentid": true, "serviceid": true,
}

var reservedExtensions = map[string]bool{"cosrecordid": true, "cosreceivedtime": true, "cosclockskew": true}

var extensionName = regexp.MustCompile(`^[a-z0-9]{1,20}$`)

// ValidateRequest validates a whole request body: {"events": [ ... ]}. It returns a *RequestError for a
// whole-request failure, and ErrInvalidInput for an invalid scope, limits or receipt time.
func ValidateRequest(body []byte, in Input) ([]Result, error) {
	if !validInput(in) {
		return nil, ErrInvalidInput
	}
	l := in.Limits
	if len(body) > l.MaxBatchBytes {
		return nil, &RequestError{Status: 413, Code: "PAYLOAD_TOO_LARGE", Message: "The request body is too large."}
	}
	spans, err := splitRequest(body, l.MaxBatchEvents)
	if err != nil {
		return nil, err
	}
	type identity struct{ service, source, id string }
	type first struct {
		index int
		hash  string
	}
	seen := make(map[identity]first)
	results := make([]Result, len(spans))
	for index, span := range spans {
		result := validateEvent(body[span.start:span.end], span.nodes, index, in)
		if result.Status == Valid {
			key := identity{result.Event.ServiceID, result.Event.Source, result.Event.ID}
			if earlier, found := seen[key]; !found {
				seen[key] = first{index, result.Event.ContentHash}
			} else if earlier.hash == result.Event.ContentHash {
				result = Result{Index: index, Status: Duplicate, EventID: result.Event.ID, HasEventID: true,
					DuplicateOf: earlier.index}
			} else {
				result = Result{Index: index, Status: Rejected, EventID: result.Event.ID, HasEventID: true,
					Code: EventIDConflict, Path: "/id"}
			}
		}
		result.Size = span.end - span.start
		results[index] = result
	}
	return results, nil
}

// validInput fails closed: a scope that is missing or malformed would let events through unscoped.
func validInput(in Input) bool {
	s, l := in.Scope, in.Limits
	for _, id := range []string{s.TenantID, s.ProjectID, s.SystemID, s.EnvironmentID} {
		if !isCanonicalUUID(id) {
			return false
		}
	}
	if s.ServiceID != "" && !isCanonicalUUID(s.ServiceID) {
		return false
	}
	for _, id := range s.LinkedServiceIDs {
		if !isCanonicalUUID(id) {
			return false
		}
	}
	within := func(value, maximum int) bool { return value > 0 && value <= maximum }
	return within(l.MaxEventBytes, maxLimitBytes) && within(l.MaxBatchBytes, maxLimitBytes) &&
		within(l.MaxBatchEvents, maxLimitEvents) && within(l.AllowedClockSkewSeconds, maxLimitSkewSeconds) &&
		!in.ReceivedAt.IsZero()
}

// span is one event's bytes in the body, and how many nodes its tree will keep.
type span struct {
	start, end, nodes int
}

// splitRequest checks that the body is JSON of the form {"events": [ ... ]} with 1 to maxEvents elements,
// and returns each element's byte span. Nothing is built for an element yet.
func splitRequest(body []byte, maxEvents int) ([]span, error) {
	notJSON := invalidRequest("The request body is not valid JSON.")
	if !utf8.Valid(body) {
		return nil, notJSON
	}
	// A byte order mark, which RFC 8259 forbids senders to add, needs no check of its own: 0xEF cannot
	// start a JSON value, so the scanner refuses it.
	s := &scanner{src: body}
	s.skipWhitespace()
	if s.peek() != '{' {
		if err := s.skipValue(); err != nil {
			return nil, notJSON
		}
		if s.skipWhitespace(); s.pos != len(body) {
			return nil, notJSON
		}
		return nil, invalidRequest("The request body must be a JSON object.")
	}
	// The shape is judged only once the whole body is known to be JSON, as the TypeScript validator does.
	shape := func(message string) ([]span, error) {
		s.pos = 0
		s.skipWhitespace()
		if err := s.skipValue(); err != nil {
			return nil, notJSON
		}
		if s.skipWhitespace(); s.pos != len(body) {
			return nil, notJSON
		}
		return nil, invalidRequest(message)
	}
	exactlyEvents := `The request body must have exactly one member, "events".`
	s.pos++
	s.skipWhitespace()
	if s.peek() == '}' {
		return shape(exactlyEvents)
	}
	if s.peek() != '"' {
		return nil, notJSON
	}
	keyStart := s.pos
	_, lone, err := s.scanString()
	if err != nil {
		return nil, notJSON
	}
	if lone || decodeString(body[keyStart:s.pos]) != "events" {
		return shape(exactlyEvents)
	}
	s.skipWhitespace()
	if s.expect(':') != nil {
		return nil, notJSON
	}
	s.skipWhitespace()
	if s.peek() != '[' {
		// Another member decides the message first, as it does in the TypeScript validator.
		if s.skipValue() != nil {
			return nil, notJSON
		}
		if s.skipWhitespace(); s.peek() == ',' {
			return shape(exactlyEvents)
		}
		return shape(`"events" must be a non-empty array.`)
	}
	s.pos++
	// Spans are kept for at most maxEvents events, so a body of half a million tiny elements costs no memory
	// beyond that. The rest are still scanned, so a later syntax error is reported first.
	var spans []span
	count := 0
	for first := true; ; first = false {
		s.skipWhitespace()
		if s.peek() == ']' {
			s.pos++
			break
		}
		if !first {
			if s.expect(',') != nil {
				return nil, notJSON
			}
			s.skipWhitespace()
		}
		start := s.pos
		s.keepDepth, s.kept = treeDepth+1, 0
		err := s.skipValue()
		s.keepDepth = 0
		if err != nil {
			return nil, notJSON
		}
		if count++; count <= maxEvents {
			spans = append(spans, span{start, s.pos, s.kept})
		}
	}
	s.skipWhitespace()
	if s.peek() == ',' {
		return shape(exactlyEvents)
	}
	if s.expect('}') != nil {
		return nil, notJSON
	}
	if s.skipWhitespace(); s.pos != len(body) {
		return nil, notJSON
	}
	if count == 0 {
		return nil, invalidRequest(`"events" must be a non-empty array.`)
	}
	if count > maxEvents {
		return nil, invalidRequest(fmt.Sprintf(`"events" may hold at most %d events.`, maxEvents))
	}
	return spans, nil
}

// rejection ends an event's validation.
type rejection struct {
	code Code
	path string
}

func validateEvent(src []byte, nodes, index int, in Input) Result {
	reject := func(r rejection, eventID string, hasID bool) Result {
		return Result{Index: index, Status: Rejected, Code: r.code, Path: r.path, EventID: eventID, HasEventID: hasID}
	}
	if src[0] != '{' {
		return reject(rejection{InvalidEvent, ""}, "", false)
	}
	if len(src) > in.Limits.MaxEventBytes {
		return reject(rejection{EventTooLarge, ""}, "", false)
	}
	t, err := parseTree(src, treeDepth, nodes)
	if err != nil {
		// splitRequest already checked the syntax.
		return reject(rejection{InvalidJSON, ""}, "", false)
	}
	if r := t.checkJSONRules(); r != nil {
		return reject(*r, "", false)
	}
	// Only the members the checks read are kept: the known attributes, and the first maxExtensions+1
	// others, since the extension check fails by the one after the limit. So an event with thousands of
	// members costs nothing per member here.
	attributes := make(map[string]int32, len(knownAttributes)+maxExtensions+1)
	order := make([]string, 0, len(knownAttributes)+maxExtensions+1)
	others := 0
	for name, value := range t.members(root) {
		text := string(t.nameKey(name))
		if !knownAttributes[text] {
			if others > maxExtensions {
				continue
			}
			others++
		}
		attributes[text] = value
		order = append(order, text)
	}
	eventID, hasID := "", false
	if id, ok := attributes["id"]; ok && t.node(id).kind == kindString {
		if value := t.text(id); isPlainText(value, 1, 128) {
			eventID, hasID = value, true
		}
	}
	event, r := t.checkAttributes(attributes, order, in)
	if r != nil {
		return reject(*r, eventID, hasID)
	}
	return Result{Index: index, Status: Valid, Event: event}
}

func pointerToken(token string) string {
	return strings.ReplaceAll(strings.ReplaceAll(token, "~", "~0"), "/", "~1")
}

// cursor is an open container in the depth-first walk of checkJSONRules.
type cursor struct {
	node int32
	// The next child to visit: for an object, a member name. none when finished.
	next int32
	// The next array position.
	position int
	// This container's own path token, if it has one.
	token pathToken
	// Below a member name that cannot appear in a path: no token is added from here down.
	opaque bool
	// An object's member names so far: the first smallObject as nodes, compared directly. In a larger
	// object, the position of the first name that repeats an earlier one, found once by sorting.
	count          int
	small          [smallObject][]byte
	firstRepeat    int
	repeatsChecked bool
}

// pathToken is one step of a path: a member name, kept as its node and written only if a path is built,
// or an array position, or nothing.
type pathToken struct {
	kind     uint8
	name     int32
	position int
}

const (
	noToken uint8 = iota
	nameToken
	positionToken
)

// pathOf builds the path of the open containers, then last. It runs only for the violation reported, so
// nothing is built per value.
func (t *tree) pathOf(stack []cursor, last pathToken) string {
	var b strings.Builder
	write := func(p pathToken) {
		switch p.kind {
		case nameToken:
			b.WriteByte('/')
			b.WriteString(pointerToken(t.text(p.name)))
		case positionToken:
			b.WriteByte('/')
			b.WriteString(strconv.Itoa(p.position))
		}
	}
	for _, c := range stack {
		write(c.token)
	}
	write(last)
	return b.String()
}

// nameKey is a member name after unescaping: the bytes inside its quotes when it has no escape, with no
// copy, or else the name decoded once. Repeats, the plain-name rule and sorting all compare these, so no
// name is decoded twice.
func (t *tree) nameKey(name int32) []byte {
	return decodeBytes(t.raw(name))
}

// isPlainMemberName reports a name that may appear in a path: 1 to 64 of A-Z, a-z, 0-9 and . _ ~ / -.
// Any other name ends the path at the object holding it, so control, bidi and markup characters, and long
// names, never reach a response.
func isPlainMemberName(name []byte) bool {
	if len(name) < 1 || len(name) > 64 {
		return false
	}
	for _, c := range name {
		switch {
		case c >= 'A' && c <= 'Z', c >= 'a' && c <= 'z', c >= '0' && c <= '9':
		case c == '.', c == '_', c == '~', c == '/', c == '-':
		default:
			return false
		}
	}
	return true
}

// smallObject is how many member names are compared directly. Larger objects are sorted once instead:
// a map of every name would cost several times the object's size.
const smallObject = 32

// isDuplicateName reports whether this member's name, given as its key, repeats an earlier one in its
// object, and counts the member.
func (t *tree) isDuplicateName(c *cursor, key []byte) bool {
	defer func() { c.count++ }()
	if c.count < smallObject {
		for _, earlier := range c.small[:c.count] {
			if bytes.Equal(earlier, key) {
				return true
			}
		}
		c.small[c.count] = key
		return false
	}
	if !c.repeatsChecked {
		c.firstRepeat, c.repeatsChecked = t.firstRepeatedName(c.node), true
	}
	return c.count == c.firstRepeat
}

// firstRepeatedName returns the position of the first member whose name repeats an earlier member's,
// after unescaping, or -1. The names are sorted once.
func (t *tree) firstRepeatedName(object int32) int {
	type entry struct {
		name     []byte
		position int
	}
	entries := make([]entry, 0, t.memberCount(object))
	for name := range t.members(object) {
		entries = append(entries, entry{t.nameKey(name), len(entries)})
	}
	slices.SortFunc(entries, func(a, b entry) int {
		if c := bytes.Compare(a.name, b.name); c != 0 {
			return c
		}
		return a.position - b.position
	})
	first := -1
	for i := 1; i < len(entries); i++ {
		if bytes.Equal(entries[i].name, entries[i-1].name) && (first < 0 || entries[i].position < first) {
			first = entries[i].position
		}
	}
	return first
}

// checkJSONRules reports the first offending value in document order (ADR-0006, section 3). It walks the
// tree depth-first with one cursor per open container, at most 33 of them. It allocates nothing per value,
// apart from decoding each escaped member name once, and sorting the names of objects of more than 32
// members.
func (t *tree) checkJSONRules() *rejection {
	stack := []cursor{{node: root, next: t.node(root).first}}
	for len(stack) > 0 {
		top := &stack[len(stack)-1]
		if top.next == none {
			stack = stack[:len(stack)-1]
			continue
		}
		var child int32
		var token pathToken
		var opaque bool
		if t.node(top.node).kind == kindObject {
			name := top.next
			child = t.node(name).next
			top.next = t.node(child).next
			// A bad or repeated name is reported at the object holding it, after the earlier members'
			// values, so the name never reaches a response or a log. A bad name is never decoded.
			if n := t.node(name); n.hasNul || n.loneSurrogate {
				return &rejection{InvalidJSON, t.pathOf(stack, pathToken{})}
			}
			key := t.nameKey(name)
			if t.isDuplicateName(top, key) {
				return &rejection{InvalidJSON, t.pathOf(stack, pathToken{})}
			}
			plain := !top.opaque && isPlainMemberName(key)
			if plain {
				token = pathToken{kind: nameToken, name: name}
			}
			opaque = !plain
		} else {
			child = top.next
			top.next = t.node(child).next
			if !top.opaque {
				token = pathToken{kind: positionToken, position: top.position}
			}
			top.position++
			opaque = top.opaque
		}
		n := t.node(child)
		switch n.kind {
		case kindObject, kindArray:
			// The event object is depth 1, so a child of the top cursor is at depth len(stack)+1.
			if len(stack)+1 > maxDepth || n.truncated {
				return &rejection{InvalidJSON, t.pathOf(stack, token)}
			}
			stack = append(stack, cursor{node: child, next: n.first, token: token, opaque: opaque})
		case kindString:
			if n.hasNul || n.loneSurrogate {
				return &rejection{InvalidJSON, t.pathOf(stack, token)}
			}
		case kindNumber:
			if !isAllowedNumber(t.raw(child)) {
				return &rejection{InvalidJSON, t.pathOf(stack, token)}
			}
		}
	}
	return nil
}

func (t *tree) checkAttributes(attributes map[string]int32, order []string, in Input) (*Event, *rejection) {
	scope := in.Scope
	fail := func(code Code, name string) *rejection { return &rejection{code, "/" + name} }
	// text reads an optional or required string attribute that must satisfy valid.
	text := func(name string, valid func(string) bool, required bool) (string, bool, *rejection) {
		i, present := attributes[name]
		if !present {
			if required {
				return "", false, fail(MissingAttribute, name)
			}
			return "", false, nil
		}
		if t.node(i).kind != kindString {
			return "", false, fail(InvalidAttribute, name)
		}
		value := t.text(i)
		if !valid(value) {
			return "", false, fail(InvalidAttribute, name)
		}
		return value, true, nil
	}
	plain := func(maxLength int) func(string) bool {
		return func(value string) bool { return isPlainText(value, 1, maxLength) }
	}

	specversion, present := attributes["specversion"]
	switch {
	case !present:
		return nil, fail(MissingAttribute, "specversion")
	case t.node(specversion).kind != kindString:
		return nil, fail(InvalidAttribute, "specversion")
	case t.text(specversion) != "1.0":
		return nil, fail(UnsupportedSpecVersion, "specversion")
	}

	id, _, r := text("id", plain(128), true)
	if r != nil {
		return nil, r
	}
	source, _, r := text("source", func(v string) bool {
		return codePointLength(v) <= 256 && v != "" && isURIReference(v, false)
	}, true)
	if r != nil {
		return nil, r
	}
	eventType, _, r := text("type", isEventType, true)
	if r != nil {
		return nil, r
	}

	timeNode, present := attributes["time"]
	if !present {
		return nil, fail(MissingAttribute, "time")
	}
	var eventMicros int64
	valid := false
	if t.node(timeNode).kind == kindString {
		eventMicros, valid = parseTime(t.text(timeNode))
	}
	if !valid {
		return nil, fail(InvalidAttribute, "time")
	}
	receivedMicros := in.ReceivedAt.UnixMicro()
	if eventMicros-receivedMicros > maxFutureMicros {
		return nil, fail(EventTimeInFuture, "time")
	}
	skew := eventMicros - receivedMicros
	if skew < 0 {
		skew = -skew
	}
	clockSkew := skew > int64(in.Limits.AllowedClockSkewSeconds)*1_000_000

	correlationID, _, r := text("correlationid", plain(128), true)
	if r != nil {
		return nil, r
	}

	data, hasData := attributes["data"]
	payload, hasPayload := attributes["payload"]
	if hasData && hasPayload {
		return nil, fail(AmbiguousData, "data")
	}
	if _, present := attributes["data_base64"]; present {
		return nil, fail(UnsupportedData, "data_base64")
	}
	body, bodyName := data, "data"
	if !hasData {
		body, bodyName = payload, "payload"
	}
	if !hasData && !hasPayload {
		return nil, fail(MissingAttribute, "data")
	}
	if t.node(body).kind != kindObject {
		return nil, fail(UnsupportedData, bodyName)
	}
	if contentType, present := attributes["datacontenttype"]; present {
		if t.node(contentType).kind != kindString {
			return nil, fail(InvalidAttribute, "datacontenttype")
		}
		if t.text(contentType) != "application/json" {
			return nil, fail(UnsupportedData, "datacontenttype")
		}
	}

	for _, check := range []struct {
		name  string
		valid func(string) bool
	}{
		{"subject", plain(256)},
		{"dataschema", func(v string) bool {
			n := codePointLength(v)
			return n >= 1 && n <= 512 && isURIReference(v, true)
		}},
		{"causationid", plain(128)},
		{"traceparent", isTraceparent},
		{"tracestate", plain(512)},
	} {
		if _, _, r := text(check.name, check.valid, false); r != nil {
			return nil, r
		}
	}

	sequence := ""
	if i, present := attributes["sequence"]; present {
		n := t.node(i)
		switch {
		case n.kind == kindString && isPlainText(t.text(i), 1, 128):
			sequence = t.text(i)
		case n.kind == kindNumber && t.raw(i)[0] != '-':
			value, ok := integerLiteral(string(t.raw(i)), 0, int32Max)
			if !ok {
				return nil, fail(InvalidAttribute, "sequence")
			}
			sequence = fmt.Sprintf("%010d", value)
		default:
			return nil, fail(InvalidAttribute, "sequence")
		}
	}

	credential := map[string]string{
		"tenantid": scope.TenantID, "projectid": scope.ProjectID,
		"systemid": scope.SystemID, "environmentid": scope.EnvironmentID,
	}
	for _, name := range scopeAttributes {
		value, present, r := text(name, isCanonicalUUID, false)
		if r != nil {
			return nil, r
		}
		if present && value != credential[name] {
			return nil, fail(ScopeMismatch, name)
		}
	}
	givenService, hasService, r := text("serviceid", isCanonicalUUID, false)
	if r != nil {
		return nil, r
	}
	if hasService && scope.ServiceID != "" && givenService != scope.ServiceID {
		return nil, fail(ScopeMismatch, "serviceid")
	}
	// The credential's own service is checked too, in case its link to the environment was removed.
	serviceID := scope.ServiceID
	if hasService {
		serviceID = givenService
	}
	if serviceID != "" && !slices.Contains(scope.LinkedServiceIDs, serviceID) {
		return nil, fail(UnknownService, "serviceid")
	}

	extensions := 0
	for _, name := range order {
		if knownAttributes[name] {
			continue
		}
		extensions++
		// A name that breaks the naming rule is not repeated in the path, which then names the event.
		if !extensionName.MatchString(name) {
			return nil, &rejection{InvalidExtension, ""}
		}
		if extensions > maxExtensions || reservedExtensions[name] || !t.isExtensionValue(attributes[name]) {
			return nil, fail(InvalidExtension, name)
		}
	}

	optional := func(name string) string {
		if i, present := attributes[name]; present {
			return t.text(i)
		}
		return ""
	}
	canonical, storedData, stored := t.normalized(attributes, body, sequence, serviceID, scope)
	return &Event{
		ID:            id,
		Source:        source,
		Type:          eventType,
		Time:          time.UnixMicro(eventMicros).UTC(),
		TimeText:      formatUTCMicros(eventMicros),
		ClockSkew:     clockSkew,
		Sequence:      sequence,
		ServiceID:     serviceID,
		CorrelationID: correlationID,
		CausationID:   optional("causationid"),
		Traceparent:   optional("traceparent"),
		Canonical:     canonical,
		ContentHash:   contentHash(canonical),
		Data:          storedData,
		Attributes:    stored,
	}, nil
}

func (t *tree) isExtensionValue(i int32) bool {
	switch n := t.node(i); n.kind {
	case kindTrue, kindFalse:
		return true
	case kindString:
		return isPlainText(t.text(i), 0, 256)
	case kindNumber:
		_, ok := integerLiteral(string(t.raw(i)), -int32Max-1, int32Max)
		return ok
	default:
		return false
	}
}

// normalized serializes the normalized event the content hash covers (ADR-0006, section 5): payload
// renamed to data, an integer sequence as its padded string, serviceid filled in from the credential,
// and the four scope attributes left out. It also returns what is stored: data alone, written once and
// reused in the canonical form, and the attributes without data but with the credential's scope.
func (t *tree) normalized(attributes map[string]int32, body int32, sequence, serviceID string,
	scope Scope) (canonical, data, stored []byte) {
	// data is about the size of the event.
	data = t.appendNode(make([]byte, 0, len(t.src)), body)
	members := make([]member, 0, len(attributes)+len(scopeAttributes)+2)
	for name, i := range attributes {
		if slices.Contains(scopeAttributes, name) || name == "sequence" || name == "serviceid" ||
			name == "data" || name == "payload" {
			continue
		}
		members = append(members, member{name: name, node: i})
	}
	if sequence != "" {
		members = append(members, member{name: "sequence", node: none, text: sequence})
	}
	if serviceID != "" {
		members = append(members, member{name: "serviceid", node: none, text: serviceID})
	}
	members = append(members, member{name: "data", node: serialized})
	canonical = t.appendMembers(make([]byte, 0, len(data)+len(t.src)-len(t.raw(body))+64), members, data)

	// Sorting moved data, so it is removed by its marker.
	members = slices.DeleteFunc(members, func(m member) bool { return m.node == serialized })
	for _, name := range scopeAttributes {
		value := map[string]string{
			"tenantid": scope.TenantID, "projectid": scope.ProjectID,
			"systemid": scope.SystemID, "environmentid": scope.EnvironmentID,
		}[name]
		members = append(members, member{name: name, node: none, text: value})
	}
	stored = t.appendMembers(make([]byte, 0, len(canonical)-len(data)+256), members, nil)
	return canonical, data, stored
}
