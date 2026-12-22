package envelope

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"runtime"
	"strconv"
	"strings"
	"testing"
	"time"
	"unicode/utf8"
)

var testContext = Input{
	Scope: Scope{
		TenantID:         "0194f1a2-0000-7000-8000-0000000000a1",
		ProjectID:        "0194f1a2-0000-7000-8000-0000000000a2",
		SystemID:         "0194f1a2-0000-7000-8000-0000000000a3",
		EnvironmentID:    "0194f1a2-0000-7000-8000-0000000000a4",
		LinkedServiceIDs: []string{"0194f1a2-0000-7000-8000-0000000000b5"},
	},
	ReceivedAt: time.Date(2026, 12, 21, 12, 0, 0, 0, time.UTC),
	Limits:     DefaultLimits,
}

const minimalEvent = `{"specversion":"1.0","id":"e1","source":"/s","type":"t.created",` +
	`"time":"2026-12-21T11:59:30Z","correlationid":"c1","data":{}}`

func request(events ...string) []byte {
	return []byte(`{"events":[` + strings.Join(events, ",") + `]}`)
}

func TestWholeRequestFailures(t *testing.T) {
	cases := map[string]struct {
		body   []byte
		status int
	}{
		"invalid UTF-8":       {append(request(minimalEvent)[:len(request(minimalEvent))-2], 0xff, ']', '}'), 400},
		"byte order mark":     {append([]byte{0xef, 0xbb, 0xbf}, request(minimalEvent)...), 400},
		"surrogate as UTF-8":  {[]byte("{\"events\":[{\"a\":\"\xed\xa0\x80\"}]}"), 400},
		"trailing data":       {append(request(minimalEvent), " x"...), 400},
		"array body":          {[]byte(`[` + minimalEvent + `]`), 400},
		"two members":         {[]byte(`{"events":[` + minimalEvent + `],"extra":1}`), 400},
		"events repeated":     {[]byte(`{"events":[` + minimalEvent + `],"events":[]}`), 400},
		"Events":              {[]byte(`{"Events":[` + minimalEvent + `]}`), 400},
		"no events":           {[]byte(`{"events":[]}`), 400},
		"events not an array": {[]byte(`{"events":{}}`), 400},
		"syntax error deep inside an event": {request(`{"data":[` + strings.Repeat("[", 50) + `1,]` +
			strings.Repeat("]", 50) + `]}`), 400},
		"over the batch size": {request(strings.Repeat(minimalEvent+",", 100) + minimalEvent), 400},
		"over the byte limit": {request(`{"a":"` + strings.Repeat("x", DefaultLimits.MaxBatchBytes) + `"}`), 413},
	}
	for name, c := range cases {
		_, err := ValidateRequest(c.body, testContext)
		var requestErr *RequestError
		if !errors.As(err, &requestErr) || requestErr.Status != c.status {
			t.Errorf("%s: got %v, want %d", name, err, c.status)
		}
	}
	// The message, as the TypeScript validator gives it, for each shape.
	exactlyOne := `The request body must have exactly one member, "events".`
	nonEmpty := `"events" must be a non-empty array.`
	for body, want := range map[string]string{
		`{"events":{},"extra":1}`:     exactlyOne,
		`{"events":null,"events":[]}`: exactlyOne,
		`{"events":5,"x":1}`:          exactlyOne,
		`{"x":1,"events":[]}`:         exactlyOne,
		`{}`:                          exactlyOne,
		`{"events":[` + minimalEvent + `],"x":1}`: exactlyOne,
		`{"events":{}}`:          nonEmpty,
		`{"events":[]}`:          nonEmpty,
		`[1]`:                    "The request body must be a JSON object.",
		`{"events":{},"extra":1`: "The request body is not valid JSON.",
	} {
		_, err := ValidateRequest([]byte(body), testContext)
		var requestErr *RequestError
		if !errors.As(err, &requestErr) || requestErr.Message != want {
			t.Errorf("%s: got %v, want %q", body, err, want)
		}
	}
	if _, err := ValidateRequest([]byte(`{"\u0065vents":[`+minimalEvent+`]}`), testContext); err != nil {
		t.Errorf("an escaped member name was not matched after unescaping: %v", err)
	}
}

// A scope that is missing or malformed, or limits that are zero or too large to be meant, stop validation:
// a wiring mistake must not let events through unscoped (fail closed).
func TestInvalidInputIsAnError(t *testing.T) {
	for _, change := range []func(*Input){
		func(c *Input) { c.Limits.MaxEventBytes = 0 },
		func(c *Input) { c.Limits.MaxBatchEvents = -1 },
		func(c *Input) { c.Limits.MaxBatchBytes = 0 },
		func(c *Input) { c.Limits.AllowedClockSkewSeconds = 0 },
		func(c *Input) { c.Limits.MaxEventBytes = 1<<30 + 1 },
		func(c *Input) { c.Limits.MaxBatchBytes = 1 << 31 },
		func(c *Input) { c.Limits.MaxBatchEvents = 1_000_000 },
		func(c *Input) { c.Limits.AllowedClockSkewSeconds = 1 << 40 },
		func(c *Input) { c.ReceivedAt = time.Time{} },
		func(c *Input) { c.Scope.TenantID = "" },
		func(c *Input) { c.Scope.ProjectID = "" },
		func(c *Input) { c.Scope.SystemID = "" },
		func(c *Input) { c.Scope.EnvironmentID = "" },
		func(c *Input) { c.Scope.TenantID = strings.ToUpper(c.Scope.TenantID) },
		func(c *Input) { c.Scope.ServiceID = "not-a-uuid" },
		func(c *Input) { c.Scope.LinkedServiceIDs = []string{"x"} },
	} {
		ctx := testContext
		change(&ctx)
		if _, err := ValidateRequest(request(minimalEvent), ctx); !errors.Is(err, ErrInvalidInput) {
			t.Errorf("got %v", err)
		}
	}
}

// An event nested 100,000 levels deep is rejected alone, and validating it allocates far less than its
// depth would cost as a tree (ADR-0010).
func TestDeepNestingRejectsOnlyItsEvent(t *testing.T) {
	const depth = 100_000
	deep := `{"specversion":"1.0","data":` + strings.Repeat("[", depth) + strings.Repeat("]", depth) + `}`
	body := request(deep, minimalEvent)
	ctx := testContext
	ctx.Limits.MaxEventBytes = DefaultLimits.MaxBatchBytes

	var before, after runtime.MemStats
	runtime.GC()
	runtime.ReadMemStats(&before)
	results, err := ValidateRequest(body, ctx)
	runtime.ReadMemStats(&after)
	if err != nil {
		t.Fatal(err)
	}
	if results[0].Status != Rejected || results[0].Code != InvalidJSON || results[1].Status != Valid {
		t.Fatalf("got %+v", results)
	}
	// The event is depth 1 and data's array depth 2, so the container at depth 33 is 31 levels below it.
	if want := "/data" + strings.Repeat("/0", maxDepth+1-2); results[0].Path != want {
		t.Fatalf("path %q, want the first container at depth 33, %q", results[0].Path, want)
	}
	// Measured: 1.1 MB, with or without -race. Keeping the whole tree instead would take about 15 MB.
	if allocated := after.TotalAlloc - before.TotalAlloc; allocated > 2<<20 {
		t.Fatalf("allocated %d bytes", allocated)
	}
}

// An oversized event is rejected after its syntax is scanned, with no tree built for it.
func TestAnOversizedEventIsRejectedWithoutATree(t *testing.T) {
	ctx := testContext
	ctx.Limits.MaxEventBytes = 1024
	big := `{"data":[` + strings.Repeat(`{"a":1},`, 100_000) + `{}]}`
	ctx.Limits.MaxBatchBytes = len(big) + 1024
	body := request(big, minimalEvent)
	var before, after runtime.MemStats
	runtime.GC()
	runtime.ReadMemStats(&before)
	results, err := ValidateRequest(body, ctx)
	runtime.ReadMemStats(&after)
	if err != nil || results[0].Code != EventTooLarge || results[1].Status != Valid {
		t.Fatalf("got %+v, %v", results, err)
	}
	// The event is 800 KB; its tree would take several megabytes.
	if allocated := after.TotalAlloc - before.TotalAlloc; allocated > 256<<10 {
		t.Fatalf("allocated %d bytes", allocated)
	}
}

// Validating an event near the size limit allocates a bounded multiple of its size, whatever its shape
// (ADR-0010): one tree node per value, allocated once, each escaped member name decoded once, and nothing
// per member of the top level beyond what the checks read. Each shape fills a whole 256 KiB event.
// Measured on 2026-12-22: at most 16.7 times, or 18.4 under -race, which make go-check uses. Task 05c
// added the stored copy of data: 17.7 times, or 19.4 under -race. The bound leaves room for that and for
// other Go releases.
func TestEventsOfEveryShapeCostABoundedMultipleOfTheirSize(t *testing.T) {
	head := `{"specversion":"1.0","id":"e1","source":"/s","type":"t.created","time":"2026-12-21T11:59:30Z",` +
		`"correlationid":"c1","data":`
	fill := func(open, close string, item func(int) string) string {
		var b strings.Builder
		b.WriteString(head + open)
		for i := 0; ; i++ {
			next := item(i)
			if b.Len()+len(next)+len(close)+2 > DefaultLimits.MaxEventBytes {
				break
			}
			if i > 0 {
				b.WriteByte(',')
			}
			b.WriteString(next)
		}
		return b.String() + close + "}"
	}
	object := func(members int) func(int) string {
		return func(int) string {
			names := make([]string, members)
			for i := range names {
				names[i] = `"k` + strconv.Itoa(i) + `":0`
			}
			return "{" + strings.Join(names, ",") + "}"
		}
	}
	escaped := func(members, length int) func(int) string {
		return func(int) string {
			names := make([]string, members)
			for i := range names {
				names[i] = `"\u0041` + strings.Repeat("x", length) + strconv.Itoa(i) + `":0`
			}
			return "{" + strings.Join(names, ",") + "}"
		}
	}
	longNames := make([]string, 32)
	for i := range longNames {
		longNames[i] = `"` + strings.Repeat(`\u0061`, 1360) + strconv.Itoa(i) + `":0`
	}
	var wideRoot strings.Builder
	wideRoot.WriteString("{")
	for i := 0; wideRoot.Len() < DefaultLimits.MaxEventBytes-20; i++ {
		if i > 0 {
			wideRoot.WriteString(",")
		}
		wideRoot.WriteString(`"` + strconv.FormatInt(int64(i), 36) + `":0`)
	}
	wideRoot.WriteString("}")
	// A rejected event is held to the same bound.
	rejected := map[string]bool{"thousands of top-level members": true}
	shapes := map[string]string{
		"objects of 32 escaped names":         fill(`{"a":[`, "]}", escaped(32, 60)),
		"objects of 32 short escaped names":   fill(`{"a":[`, "]}", escaped(32, 0)),
		"one object of 32 long escaped names": head + "{" + strings.Join(longNames, ",") + "}}",
		"thousands of top-level members":      wideRoot.String(),
		"numbers":                             fill(`{"a":[`, "]}", func(int) string { return "0" }),
		"one object of many members":          fill("{", "}", func(i int) string { return `"` + strconv.FormatInt(int64(i), 16) + `":0` }),
		"empty objects":                       fill(`{"a":[`, "]}", func(int) string { return "{}" }),
		"objects of 2 members":                fill(`{"a":[`, "]}", object(2)),
		"objects of 32 members":               fill(`{"a":[`, "]}", object(32)),
		"objects of 33 members":               fill(`{"a":[`, "]}", object(33)),
		"empty strings":                       fill(`{"a":[`, "]}", func(int) string { return `""` }),
		// The event, data and data.a are depths 1 to 3, so 29 more reach the limit of 32.
		"arrays 32 deep": fill(`{"a":[`, "]}", func(int) string { return strings.Repeat("[", 29) + strings.Repeat("]", 29) }),
	}
	for name, event := range shapes {
		body := request(event)
		var before, after runtime.MemStats
		runtime.GC()
		runtime.ReadMemStats(&before)
		results, err := ValidateRequest(body, testContext)
		runtime.ReadMemStats(&after)
		if err != nil || (results[0].Status == Valid) == rejected[name] {
			t.Fatalf("%s: got %+v, %v", name, results, err)
		}
		if allocated := after.TotalAlloc - before.TotalAlloc; allocated > 24*uint64(len(event)) {
			t.Errorf("%s: allocated %d bytes for a %d-byte event", name, allocated, len(event))
		}
	}
}

// The gateway's receipt time has microseconds, and the bounds compare at that precision.
func TestReceiptTimeBoundsUseMicroseconds(t *testing.T) {
	in := testContext
	in.ReceivedAt = time.Date(2026, 12, 21, 12, 0, 0, 500_000, time.UTC) // 12:00:00.000500
	cases := map[string]struct {
		status    Status
		clockSkew bool
	}{
		// The allowed skew is 300 s.
		"2026-12-21T12:05:00.0005Z":   {Valid, false},
		"2026-12-21T12:05:00.000501Z": {Valid, true},
		"2026-12-21T11:55:00.0005Z":   {Valid, false},
		"2026-12-21T11:55:00.000499Z": {Valid, true},
		// 24 hours ahead is accepted, one microsecond more is not.
		"2026-12-22T12:00:00.0005Z":   {Valid, true},
		"2026-12-22T12:00:00.000501Z": {Rejected, false},
	}
	for eventTime, want := range cases {
		event := strings.Replace(minimalEvent, "2026-12-21T11:59:30Z", eventTime, 1)
		results, err := ValidateRequest(request(event), in)
		if err != nil {
			t.Fatal(err)
		}
		r := results[0]
		if r.Status != want.status || (r.Status == Valid && r.Event.ClockSkew != want.clockSkew) {
			t.Errorf("%s: got %+v", eventTime, r)
		}
	}
}

func TestStringDecoding(t *testing.T) {
	cases := map[string]string{
		`"plain"`:                "plain",
		`"a\"b\\c\/d"`:           `a"b\c/d`,
		`"\b\f\n\r\t"`:           "\b\f\n\r\t",
		`"\u00e9\u20AC"`:         "é€",
		`"\ud83d\ude00 smile"`:   "😀 smile",
		`"mixed é \u00e9 and 😀"`: "mixed é é and 😀",
	}
	for in, want := range cases {
		if got := decodeString([]byte(in)); got != want {
			t.Errorf("%s: got %q want %q", in, got, want)
		}
	}
}

func TestCanonicalStrings(t *testing.T) {
	cases := map[string]string{
		"\"\\":                  `"\"\\"`,
		"\b\t\n\f\r":            `"\b\t\n\f\r"`,
		"\x01\x1f":              `"\u0001\u001f"`,
		"\x7f\u2028\u2029<>&é😀": "\"\x7f\u2028\u2029<>&é😀\"",
	}
	for in, want := range cases {
		if got := string(appendString(nil, in)); got != want {
			t.Errorf("%q: got %s want %s", in, got, want)
		}
	}
	if compareUTF16("\uff61", "\U0001F600") <= 0 {
		t.Error("U+FF61 must sort after U+1F600 by UTF-16 code units")
	}
}

// FuzzValidateRequest checks properties every input must keep: no panic, the same result twice, paths
// without control characters, and for every valid event a canonical form that is JSON and hashes to its
// content hash.
func FuzzValidateRequest(f *testing.F) {
	f.Add(request(minimalEvent))
	f.Add(request(minimalEvent, minimalEvent))
	f.Add(request(`{"specversion":"1.0","data":{"\u0000":1}}`))
	f.Add(request(`{"a":"\ud800","b":1e-100000,"c":[[[[[]]]]]}`))
	f.Add([]byte(`{"events":[1,"x",null,[],{}]}`))
	f.Fuzz(func(t *testing.T, body []byte) {
		first, err1 := ValidateRequest(body, testContext)
		second, err2 := ValidateRequest(body, testContext)
		if (err1 == nil) != (err2 == nil) || len(first) != len(second) {
			t.Fatal("two runs disagree")
		}
		if err1 != nil {
			var requestErr *RequestError
			if !errors.As(err1, &requestErr) || (requestErr.Status != 400 && requestErr.Status != 413) {
				t.Fatalf("unexpected error %v", err1)
			}
			return
		}
		for i, r := range first {
			if strings.ContainsFunc(r.Path, func(c rune) bool { return c < 0x20 || c == 0x7f }) || !utf8.ValidString(r.Path) {
				t.Fatalf("path %q", r.Path)
			}
			if r.Status != Valid {
				if second[i].Status != r.Status || second[i].Code != r.Code || second[i].Path != r.Path {
					t.Fatal("two runs disagree")
				}
				continue
			}
			if !json.Valid(r.Event.Canonical) {
				t.Fatalf("canonical form is not JSON: %s", r.Event.Canonical)
			}
			sum := sha256.Sum256(r.Event.Canonical)
			if hex.EncodeToString(sum[:]) != r.Event.ContentHash || string(second[i].Event.Canonical) != string(r.Event.Canonical) {
				t.Fatal("hash or canonical form unstable")
			}
		}
	})
}

// FuzzSyntaxAgreesWithEncodingJSON checks that the tokenizer accepts exactly the texts encoding/json
// accepts, for valid UTF-8 without a byte order mark.
func FuzzSyntaxAgreesWithEncodingJSON(f *testing.F) {
	for _, seed := range []string{`{}`, `[1,2]`, `{"a":"\u0000"}`, `-0.1e+5`, `{"a":1,}`, `[01]`, `"\x"`, `tru`, ` null `} {
		f.Add([]byte(seed))
	}
	f.Fuzz(func(t *testing.T, input []byte) {
		if !utf8.Valid(input) || len(input) > 4096 {
			return
		}
		s := &scanner{src: input}
		s.skipWhitespace()
		ours := s.skipValue() == nil
		if ours {
			s.skipWhitespace()
			ours = s.pos == len(input)
		}
		if ours != json.Valid(input) {
			t.Fatalf("tokenizer says %v, encoding/json says %v, for %q", ours, json.Valid(input), input)
		}
	})
}

// splitRequest counts exactly the nodes parseTree keeps, so a tree is allocated once at its final size.
func TestTheNodeCountMatchesTheTree(t *testing.T) {
	events := sharedEvents(t)
	events = append(events,
		[]byte(`{"data":`+strings.Repeat("[", 60)+strings.Repeat("]", 60)+`}`),
		[]byte(`{"data":`+strings.Repeat(`{"a":`, 40)+`1`+strings.Repeat("}", 40)+`}`),
		[]byte(`{"a":[`+strings.Repeat("0,", 1000)+`0],"b":{"x":"y","z":[{},[]]}}`),
	)
	for _, event := range events {
		if !json.Valid(event) {
			continue
		}
		s := &scanner{src: event, keepDepth: treeDepth + 1}
		if err := s.skipValue(); err != nil {
			t.Fatal(err)
		}
		tr, err := parseTree(event, treeDepth, 0)
		if err != nil {
			t.Fatal(err)
		}
		if s.kept != len(tr.nodes) {
			t.Fatalf("counted %d nodes, the tree has %d, for %.80s", s.kept, len(tr.nodes), event)
		}
	}
}

// Objects of more than 32 members find repeated names by sorting, and must report exactly what the
// direct comparison does: the object's path, after any violation in an earlier member's value.
func TestRepeatedNamesInLargeObjects(t *testing.T) {
	member := func(i int) string { return `"k` + strconv.Itoa(i) + `":0` }
	object := func(n int, change func(i int) string) string {
		names := make([]string, n)
		for i := range names {
			names[i] = member(i)
			if s := change(i); s != "" {
				names[i] = s
			}
		}
		return "{" + strings.Join(names, ",") + "}"
	}
	event := func(data string) string {
		return strings.Replace(minimalEvent, `"data":{}`, `"data":{"o":`+data+`}`, 1)
	}
	cases := map[string]struct {
		data string
		path string
	}{
		"member 35 repeats member 3": {object(40, func(i int) string {
			if i == 35 {
				return member(3)
			}
			return ""
		}), "/data/o"},
		"a repeat written with an escape": {object(40, func(i int) string {
			if i == 38 {
				return `"\u006b7":0`
			}
			return ""
		}), "/data/o"},
		"an earlier member's violation comes first": {object(40, func(i int) string {
			switch i {
			case 20:
				return `"k20":1e21`
			case 35:
				return member(3)
			}
			return ""
		}), "/data/o/k20"},
		"a later member's violation comes after the repeat": {object(40, func(i int) string {
			switch i {
			case 35:
				return member(3)
			case 36:
				return `"k36":1e21`
			}
			return ""
		}), "/data/o"},
	}
	for name, c := range cases {
		results, err := ValidateRequest(request(event(c.data)), testContext)
		if err != nil {
			t.Fatal(err)
		}
		if r := results[0]; r.Code != InvalidJSON || r.Path != c.path {
			t.Errorf("%s: got %s at %q, want INVALID_JSON at %q", name, r.Code, r.Path, c.path)
		}
	}
	results, err := ValidateRequest(request(event(object(100, func(int) string { return "" }))), testContext)
	if err != nil || results[0].Status != Valid {
		t.Fatalf("100 distinct members: got %+v, %v", results, err)
	}
}

// A body of half a million tiny elements is refused for its count without keeping a span for each.
func TestATooLongEventsListCostsLittle(t *testing.T) {
	body := []byte(`{"events":[0` + strings.Repeat(",0", DefaultLimits.MaxBatchBytes/2-8) + `]}`)
	var before, after runtime.MemStats
	runtime.GC()
	runtime.ReadMemStats(&before)
	_, err := ValidateRequest(body, testContext)
	runtime.ReadMemStats(&after)
	var requestErr *RequestError
	if !errors.As(err, &requestErr) || requestErr.Status != 400 {
		t.Fatalf("got %v", err)
	}
	if allocated := after.TotalAlloc - before.TotalAlloc; allocated > 64<<10 {
		t.Fatalf("allocated %d bytes", allocated)
	}
}

// What is stored follows ADR-0006, section 4: payload becomes data, an integer sequence becomes its padded
// string, the scope comes from the credential, the credential's service fills a missing serviceid, and
// the stored attributes never hold data.
func TestStoredFormIsNormalized(t *testing.T) {
	in := testContext
	in.Scope.ServiceID = "0194f1a2-0000-7000-8000-0000000000b5"
	event := `{"specversion":"1.0","id":"e1","source":"/s","type":"t.created","time":"2026-12-21T11:59:30+01:00",` +
		`"correlationid":"c1","causationid":"k1","sequence":7,"tenantid":"0194f1a2-0000-7000-8000-0000000000a1",` +
		`"traceparent":"00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01","ext":true,` +
		`"payload":{"b":1.50,"a":"x"}}`
	results, err := ValidateRequest(request(event), in)
	if err != nil || results[0].Status != Valid {
		t.Fatalf("got %+v, %v", results, err)
	}
	e := results[0].Event
	if string(e.Data) != `{"a":"x","b":1.50}` {
		t.Errorf("data %s", e.Data)
	}
	var stored map[string]any
	if err := json.Unmarshal(e.Attributes, &stored); err != nil {
		t.Fatal(err)
	}
	want := map[string]any{
		"specversion": "1.0", "id": "e1", "source": "/s", "type": "t.created",
		"time": "2026-12-21T11:59:30+01:00", "correlationid": "c1", "causationid": "k1",
		"sequence": "0000000007", "ext": true,
		"traceparent": "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01",
		"tenantid":    in.Scope.TenantID, "projectid": in.Scope.ProjectID,
		"systemid": in.Scope.SystemID, "environmentid": in.Scope.EnvironmentID,
		"serviceid": in.Scope.ServiceID,
	}
	if len(stored) != len(want) {
		t.Errorf("stored %v", stored)
	}
	for name, value := range want {
		if stored[name] != value {
			t.Errorf("%s: stored %v, want %v", name, stored[name], value)
		}
	}
	if e.CorrelationID != "c1" || e.CausationID != "k1" || e.Traceparent != want["traceparent"] {
		t.Errorf("attributes %+v", e)
	}
	// The hash still covers the canonical form, which holds data and leaves the scope out.
	if !strings.Contains(string(e.Canonical), `"data":{"a":"x","b":1.50}`) ||
		strings.Contains(string(e.Canonical), "tenantid") {
		t.Errorf("canonical %s", e.Canonical)
	}
}
