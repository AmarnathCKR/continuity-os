package envelope

// The differential test of ADR-0010: the same generated requests go through this validator and the
// TypeScript one (packages/event-schema), and every result must match.
//
// Go caches test results by the files a test reads only inside this module, and the shared fixtures and
// the TypeScript validator are outside it. So `make go-check` runs this package with -count=1. The inputs are the shared fixture
// events, mutated by a seeded generator towards the edges the rules care about.

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"math/rand/v2"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strconv"
	"strings"
	"testing"
	"time"
)

// differentialCases is how many requests are compared. One node run validates them all.
const differentialCases = 6000

// snippets are inserted or swapped in: escapes, numbers, attribute members, times and characters each
// rule depends on.
var snippets = []string{
	`"`, `\`, `\u0000`, `\ud800`, `\udc00`, `\ud83d\ude00`, `\u2028`, `\u00ad`, `\/`, `{`, `}`, `[`, `]`,
	`,`, `:`, ` `, "\t", `0`, `-0`, `1e21`, `1E-20`, `1e+020`, `1e-100000`, `0.10`, `2147483648`,
	`2147483647`, `-2147483649`, `-1`, `00`, `null`, `true`, `false`, `{}`, `[]`, `[[[[[[[[[[`,
	`"x":1,`, `"id":"e1",`, `"payload":{},`, `"data":{},`, `"data":1,`, `"data_base64":"",`,
	`"datacontenttype":"text/plain",`, `"tenantid":"0194f1a2-0000-7000-8000-0000000000a1",`,
	`"tenantid":"0194F1A2-0000-7000-8000-0000000000A1",`, `"serviceid":"0194f1a2-0000-7000-8000-0000000000b5",`,
	`"serviceid":"0194f1a2-0000-7000-8000-0000000000b6",`, `"sequence":7,`, `"sequence":"7",`,
	`"ext":"v",`, `"ext":1.5,`, `"Data":1,`, `"cosrecordid":"x",`, `"traceparent":"00-` +
		strings.Repeat("a", 32) + `-` + strings.Repeat("b", 16) + `-01",`,
	`"source":"http://[::1]:80/x?y#z",`, `"source":"a b",`, `"dataschema":"rel/path",`,
	"é", "\u202e", "\u00ad", "😀", "\u2028", `T`, `t`, `Z`, `z`, `+05:30`, `-23:59`, `.123456789`,
	`.1234567891`, `60`, `9999`, `0000`, `0001`, `02-29`, `2027`, `%`, `%zz`, `#`, `@`, `~`, `/`,
}

// mutate applies a few random edits to an event's bytes.
func mutate(r *rand.Rand, event []byte) []byte {
	out := bytes.Clone(event)
	for range r.IntN(4) {
		if len(out) == 0 {
			break
		}
		at := r.IntN(len(out))
		snippet := []byte(snippets[r.IntN(len(snippets))])
		switch r.IntN(6) {
		case 0: // Replace one byte.
			out = append(out[:at], append(snippet, out[at+1:]...)...)
		case 1, 2: // Insert.
			out = append(out[:at], append(snippet, out[at:]...)...)
		case 3: // Delete a short range.
			end := min(len(out), at+1+r.IntN(8))
			out = append(out[:at], out[end:]...)
		case 4: // Repeat a range, which can repeat a member.
			end := min(len(out), at+1+r.IntN(40))
			out = append(out[:end], append(bytes.Clone(out[at:end]), out[end:]...)...)
		case 5: // Change a digit or the case of a letter.
			switch c := out[at]; {
			case c >= '0' && c <= '9':
				out[at] = byte('0' + r.IntN(10))
			case c >= 'a' && c <= 'z':
				out[at] = c - 32
			case c >= 'A' && c <= 'Z':
				out[at] = c + 32
			}
		}
	}
	return out
}

// sharedEvents returns every event in the shared fixtures, exactly as written.
func sharedEvents(t *testing.T) [][]byte {
	var fixtures eventFixtures
	readShared(t, "fixtures/events.json", &fixtures)
	var hashes struct {
		Cases []struct {
			Raw string `json:"raw"`
		} `json:"cases"`
	}
	readShared(t, "fixtures/content-hash.json", &hashes)
	var events [][]byte
	for _, c := range fixtures.Cases {
		events = append(events, c.eventBytes())
	}
	for _, c := range hashes.Cases {
		events = append(events, []byte(c.Raw))
	}
	return events
}

// corpusEntry is one request and the context it is validated with.
type corpusEntry struct {
	body    []byte
	variant int
}

// wrappers are request shapes around one event, for the whole-request checks.
var wrappers = []string{
	`{"events":{},"extra":1}`, `{"events":null,"events":[]}`, `{"events":5,"x":1}`, `{"x":1,"events":[%s]}`,
	`{"events":[%s],"events":[%s]}`, `{}`, `[]`, `[%s]`, `{"events":[]}`, `{"events":[%s]} x`, `{"events":"a"}`,
	` {"events":[%s]} `, `{"events":[%s],}`, `{"\u0065vents":[%s]}`, `{"Events":[%s]}`, `{"events":[%s]`,
	`{"events":[%s,]}`, `{"events":[,%s]}`, `{"events" [%s]}`, `"events"`, ``, `{"events":[%s,%s,%s,%s]}`,
	`{"events":[%s]}` + "\n", `{"events":[1,2,3,4,5,6,7,8,9,10]}`, `{"events":[%s],"extra":{"deep":[[[]]]}}`,
	`{"\ud800":[%s]}`, `{"events":[%s]}` + "\x00",
}

// generateRequests builds request bodies of one to four events, some repeated (for duplicates and
// conflicts), some mutated, and a few with a mutated wrapper, then each wrapper shape. Each is validated
// with one of four contexts.
func generateRequests(t *testing.T) []corpusEntry {
	events := sharedEvents(t)
	r := rand.New(rand.NewPCG(2026, 12))
	var corpus []corpusEntry
	for _, wrapper := range wrappers {
		for variant := range contextVariants {
			event := events[r.IntN(len(events))]
			body := strings.ReplaceAll(wrapper, "%s", string(event))
			corpus = append(corpus, corpusEntry{[]byte(body), variant})
		}
	}
	// Objects of 30 to 36 members cross the 32 at which repeated names are found by sorting, not by
	// comparison. Some repeat an earlier name, written with or without an escape.
	for range 300 {
		members := make([]string, 30+r.IntN(7))
		for i := range members {
			members[i] = `"k` + strconv.Itoa(i) + `":` + strconv.Itoa(r.IntN(3))
		}
		if r.IntN(2) == 0 {
			at := 1 + r.IntN(len(members)-1)
			earlier := r.IntN(at)
			name := `"k` + strconv.Itoa(earlier) + `"`
			if r.IntN(2) == 0 {
				name = `"\u006b` + strconv.Itoa(earlier) + `"`
			}
			members[at] = name + ":0"
		}
		event := `{"specversion":"1.0","id":"e1","source":"/s","type":"t.created","time":"2026-12-21T11:59:30Z",` +
			`"correlationid":"c1","data":{` + strings.Join(members, ",") + `}}`
		body := []byte(`{"events":[` + string(mutate(r, []byte(event))) + `]}`)
		corpus = append(corpus, corpusEntry{body, r.IntN(len(contextVariants))})
	}
	for len(corpus) < differentialCases {
		var parts [][]byte
		for range 1 + r.IntN(4) {
			event := events[r.IntN(len(events))]
			if len(parts) > 0 && r.IntN(4) == 0 {
				event = parts[r.IntN(len(parts))]
			}
			if r.IntN(3) > 0 {
				event = mutate(r, event)
			}
			parts = append(parts, event)
		}
		body := append(append([]byte(`{"events":[`), bytes.Join(parts, []byte(","))...), "]}"...)
		if r.IntN(20) == 0 {
			body = mutate(r, body)
		}
		// Most mutations that break the syntax fail the whole request, which exercises little. Keep one in
		// ten of those. encoding/json decides, not either validator, so neither one's mistakes are
		// filtered out.
		if !json.Valid(body) && r.IntN(10) > 0 {
			continue
		}
		corpus = append(corpus, corpusEntry{body, r.IntN(len(contextVariants))})
	}
	return corpus
}

// contextVariants are the contexts of validate-corpus.ts, in the same order: the fixtures' context, then
// that context with a credential service, with small limits, and with a receipt time between seconds.
var contextVariants = []func(Input) Input{
	func(in Input) Input { return in },
	func(in Input) Input { in.Scope.ServiceID = "0194f1a2-0000-7000-8000-0000000000b5"; return in },
	func(in Input) Input {
		in.Limits = Limits{MaxEventBytes: 200, MaxBatchEvents: 3, MaxBatchBytes: 4096, AllowedClockSkewSeconds: 60}
		return in
	},
	func(in Input) Input { in.ReceivedAt = in.ReceivedAt.Add(123 * time.Millisecond); return in },
}

// differentialResult is a request's outcome in the form validate-corpus.ts prints.
func differentialResult(t *testing.T, entry corpusEntry) any {
	results, err := ValidateRequest(entry.body, contextVariants[entry.variant](fixturesInput(t)))
	if err != nil {
		requestErr, ok := err.(*RequestError)
		if !ok {
			t.Fatalf("unexpected error %v", err)
		}
		return map[string]any{"status": float64(requestErr.Status), "code": requestErr.Code, "message": requestErr.Message}
	}
	events := make([]any, len(results))
	for i, r := range results {
		out := asFixture(r)
		if r.Status == Valid {
			out["contentHash"] = r.Event.ContentHash
		}
		events[i] = out
	}
	return map[string]any{"events": events}
}

var cachedFixturesInput *Input

// fixturesInput is the context of events.json.
func fixturesInput(t *testing.T) Input {
	if cachedFixturesInput == nil {
		var fixtures eventFixtures
		readShared(t, "fixtures/events.json", &fixtures)
		in := sharedContext(t, fixtures.Context, nil, nil)
		cachedFixturesInput = &in
	}
	return *cachedFixturesInput
}

func TestTheGoAndTypeScriptValidatorsAgree(t *testing.T) {
	node, err := exec.LookPath("node")
	if err != nil {
		t.Fatal("node is required for the differential test; see `make doctor`")
	}
	entries := generateRequests(t)
	corpus := filepath.Join(t.TempDir(), "corpus.jsonl")
	var lines bytes.Buffer
	for _, entry := range entries {
		line, _ := json.Marshal(map[string]any{"body": base64.StdEncoding.EncodeToString(entry.body), "variant": entry.variant})
		lines.Write(append(line, '\n'))
	}
	if err := os.WriteFile(corpus, lines.Bytes(), 0o600); err != nil {
		t.Fatal(err)
	}
	command := exec.Command(node, sharedDir+"scripts/validate-corpus.ts", corpus)
	var stderr bytes.Buffer
	command.Stderr = &stderr
	output, err := command.Output()
	if err != nil {
		t.Fatalf("node: %v\n%s", err, stderr.String())
	}
	typescript := strings.Split(strings.TrimSuffix(string(output), "\n"), "\n")
	if len(typescript) != len(entries) {
		t.Fatalf("%d results from node for %d requests", len(typescript), len(entries))
	}

	outcomes := map[string]int{}
	mismatches := 0
	for i, entry := range entries {
		var want any
		if err := json.Unmarshal([]byte(typescript[i]), &want); err != nil {
			t.Fatal(err)
		}
		got := differentialResult(t, entry)
		// Round-trip through JSON so both sides have the same types.
		encoded, _ := json.Marshal(got)
		_ = json.Unmarshal(encoded, &got)
		if !reflect.DeepEqual(got, want) {
			mismatches++
			if mismatches <= 5 {
				t.Errorf("request %d (context %d) disagrees\nbody %q\ngo         %s\ntypescript %s",
					i, entry.variant, entry.body, encoded, typescript[i])
			}
		}
		countOutcomes(outcomes, want)
	}
	if mismatches > 0 {
		t.Fatalf("%d of %d requests disagree", mismatches, len(entries))
	}
	// The generator must reach every kind of outcome, or the comparison proves little.
	for _, outcome := range []string{"400", "valid", "duplicate", string(EventIDConflict), string(InvalidJSON),
		string(InvalidEvent), string(InvalidAttribute), string(MissingAttribute), string(InvalidExtension),
		string(UnsupportedData), string(ScopeMismatch), string(AmbiguousData)} {
		if outcomes[outcome] < 5 {
			t.Errorf("only %d requests reached %s: %v", outcomes[outcome], outcome, outcomes)
		}
	}
	t.Logf("outcomes: %v", outcomes)
}

func countOutcomes(outcomes map[string]int, result any) {
	m := result.(map[string]any)
	if status, ok := m["status"]; ok {
		outcomes[fmt.Sprint(status)]++
		return
	}
	for _, e := range m["events"].([]any) {
		event := e.(map[string]any)
		if code, ok := event["code"]; ok {
			outcomes[code.(string)]++
		} else {
			outcomes[event["status"].(string)]++
		}
	}
}
