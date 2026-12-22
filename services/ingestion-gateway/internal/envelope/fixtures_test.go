package envelope

// Runs the shared fixtures in packages/event-schema/fixtures, the same files the TypeScript validator
// runs, case by case.

import (
	"encoding/base64"
	"encoding/json"
	"fmt"
	"os"
	"reflect"
	"testing"
	"time"
)

const sharedDir = "../../../../packages/event-schema/"

type fixtureScope struct {
	TenantID         *string  `json:"tenantId"`
	ProjectID        *string  `json:"projectId"`
	SystemID         *string  `json:"systemId"`
	EnvironmentID    *string  `json:"environmentId"`
	ServiceID        *string  `json:"serviceId"`
	LinkedServiceIDs []string `json:"linkedServiceIds"`
}

type fixtureLimits struct {
	MaxEventBytes           *int `json:"maxEventBytes"`
	MaxBatchEvents          *int `json:"maxBatchEvents"`
	MaxBatchBytes           *int `json:"maxBatchBytes"`
	AllowedClockSkewSeconds *int `json:"allowedClockSkewSeconds"`
}

type fixtureContext struct {
	Scope      fixtureScope  `json:"scope"`
	ReceivedAt string        `json:"receivedAt"`
	Limits     fixtureLimits `json:"limits"`
}

func readShared(t testing.TB, name string, into any) {
	t.Helper()
	data, err := os.ReadFile(sharedDir + name)
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(data, into); err != nil {
		t.Fatalf("%s: %v", name, err)
	}
}

// sharedContext returns the context of events.json, with a case's overrides applied.
func sharedContext(t testing.TB, base fixtureContext, scope *fixtureScope, limits *fixtureLimits) Input {
	t.Helper()
	pick := func(override, value *string) string {
		if override != nil {
			return *override
		}
		if value != nil {
			return *value
		}
		return ""
	}
	pickInt := func(override, value *int) int {
		if override != nil {
			return *override
		}
		return *value
	}
	if scope == nil {
		scope = &fixtureScope{}
	}
	if limits == nil {
		limits = &fixtureLimits{}
	}
	linked := base.Scope.LinkedServiceIDs
	if scope.LinkedServiceIDs != nil {
		linked = scope.LinkedServiceIDs
	}
	receivedAt, err := time.Parse(time.RFC3339Nano, base.ReceivedAt)
	if err != nil {
		t.Fatal(err)
	}
	return Input{
		Scope: Scope{
			TenantID:         pick(scope.TenantID, base.Scope.TenantID),
			ProjectID:        pick(scope.ProjectID, base.Scope.ProjectID),
			SystemID:         pick(scope.SystemID, base.Scope.SystemID),
			EnvironmentID:    pick(scope.EnvironmentID, base.Scope.EnvironmentID),
			ServiceID:        pick(scope.ServiceID, base.Scope.ServiceID),
			LinkedServiceIDs: linked,
		},
		ReceivedAt: receivedAt,
		Limits: Limits{
			MaxEventBytes:           pickInt(limits.MaxEventBytes, base.Limits.MaxEventBytes),
			MaxBatchEvents:          pickInt(limits.MaxBatchEvents, base.Limits.MaxBatchEvents),
			MaxBatchBytes:           pickInt(limits.MaxBatchBytes, base.Limits.MaxBatchBytes),
			AllowedClockSkewSeconds: pickInt(limits.AllowedClockSkewSeconds, base.Limits.AllowedClockSkewSeconds),
		},
	}
}

type eventCase struct {
	Name   string          `json:"name"`
	Scope  *fixtureScope   `json:"scope"`
	Limits *fixtureLimits  `json:"limits"`
	Raw    *string         `json:"raw"`
	Event  json.RawMessage `json:"event"`
	Expect map[string]any  `json:"expect"`
}

type eventFixtures struct {
	Context fixtureContext `json:"context"`
	Cases   []eventCase    `json:"cases"`
}

// eventBytes is a case's event exactly as written in the file, or its raw text.
func (c eventCase) eventBytes() []byte {
	if c.Raw != nil {
		return []byte(*c.Raw)
	}
	return c.Event
}

// asFixture converts a result to the keys and values the fixtures use.
func asFixture(r Result) map[string]any {
	out := map[string]any{"status": string(r.Status)}
	switch r.Status {
	case Valid:
		out["time"] = r.Event.TimeText
		out["clockSkew"] = r.Event.ClockSkew
		out["sequence"] = nilIfEmpty(r.Event.Sequence)
		out["serviceId"] = nilIfEmpty(r.Event.ServiceID)
	case Duplicate:
		out["eventId"] = r.EventID
		out["duplicateOf"] = float64(r.DuplicateOf)
	case Rejected:
		out["code"] = string(r.Code)
		out["path"] = r.Path
		out["eventId"] = nil
		if r.HasEventID {
			out["eventId"] = r.EventID
		}
	}
	return out
}

func nilIfEmpty(s string) any {
	if s == "" {
		return nil
	}
	return s
}

// only keeps the keys that expected states, as the TypeScript test compares them.
func only(actual, expected map[string]any) map[string]any {
	out := make(map[string]any, len(expected))
	for key := range expected {
		out[key] = actual[key]
	}
	return out
}

func TestEventFixtures(t *testing.T) {
	var fixtures eventFixtures
	readShared(t, "fixtures/events.json", &fixtures)
	if len(fixtures.Cases) < 190 {
		t.Fatalf("only %d cases: is the file being read?", len(fixtures.Cases))
	}
	for _, c := range fixtures.Cases {
		t.Run(c.Name, func(t *testing.T) {
			body := append(append([]byte(`{"events":[`), c.eventBytes()...), "]}"...)
			results, err := ValidateRequest(body, sharedContext(t, fixtures.Context, c.Scope, c.Limits))
			if err != nil {
				t.Fatalf("the request itself must be valid: %v", err)
			}
			actual := asFixture(results[0])
			// Valid cases compare every key; rejected ones compare eventId only when the case states it.
			if c.Expect["status"] == "rejected" {
				if _, stated := c.Expect["eventId"]; !stated {
					delete(actual, "eventId")
				}
			}
			if !reflect.DeepEqual(actual, c.Expect) {
				t.Fatalf("got %v\nwant %v", actual, c.Expect)
			}
		})
	}
}

type requestCase struct {
	Name       string         `json:"name"`
	Limits     *fixtureLimits `json:"limits"`
	Body       *string        `json:"body"`
	BodyBase64 *string        `json:"bodyBase64"`
	Expect     struct {
		Status *float64         `json:"status"`
		Code   *string          `json:"code"`
		Events []map[string]any `json:"events"`
	} `json:"expect"`
}

func TestRequestFixtures(t *testing.T) {
	var events eventFixtures
	readShared(t, "fixtures/events.json", &events)
	var fixtures struct {
		Cases []requestCase `json:"cases"`
	}
	readShared(t, "fixtures/requests.json", &fixtures)
	if len(fixtures.Cases) < 20 {
		t.Fatalf("only %d cases", len(fixtures.Cases))
	}
	for _, c := range fixtures.Cases {
		t.Run(c.Name, func(t *testing.T) {
			var body []byte
			switch {
			case c.BodyBase64 != nil:
				decoded, err := base64.StdEncoding.DecodeString(*c.BodyBase64)
				if err != nil {
					t.Fatal(err)
				}
				body = decoded
			case c.Body != nil:
				body = []byte(*c.Body)
			}
			results, err := ValidateRequest(body, sharedContext(t, events.Context, nil, c.Limits))
			if c.Expect.Events == nil {
				requestErr, ok := err.(*RequestError)
				if !ok {
					t.Fatalf("got %v, %v; want a whole-request failure", results, err)
				}
				got := fmt.Sprint(requestErr.Status, " ", requestErr.Code)
				want := fmt.Sprint(int(*c.Expect.Status), " ", *c.Expect.Code)
				if got != want {
					t.Fatalf("got %s, want %s", got, want)
				}
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			if len(results) != len(c.Expect.Events) {
				t.Fatalf("%d results, want %d", len(results), len(c.Expect.Events))
			}
			for i, expected := range c.Expect.Events {
				if actual := only(asFixture(results[i]), expected); !reflect.DeepEqual(actual, expected) {
					t.Errorf("event %d: got %v\nwant %v", i, actual, expected)
				}
			}
		})
	}
}

func TestContentHashVectors(t *testing.T) {
	var events eventFixtures
	readShared(t, "fixtures/events.json", &events)
	var fixtures struct {
		Cases []struct {
			Name      string  `json:"name"`
			Raw       string  `json:"raw"`
			ServiceID *string `json:"serviceId"`
			Canonical string  `json:"canonical"`
			SHA256    string  `json:"sha256"`
		} `json:"cases"`
	}
	readShared(t, "fixtures/content-hash.json", &fixtures)
	if len(fixtures.Cases) < 5 {
		t.Fatalf("only %d cases", len(fixtures.Cases))
	}
	for _, c := range fixtures.Cases {
		t.Run(c.Name, func(t *testing.T) {
			ctx := sharedContext(t, events.Context, &fixtureScope{ServiceID: c.ServiceID}, nil)
			results, err := ValidateRequest([]byte(`{"events":[`+c.Raw+`]}`), ctx)
			if err != nil {
				t.Fatal(err)
			}
			if results[0].Status != Valid {
				t.Fatalf("not valid: %+v", results[0])
			}
			event := results[0].Event
			if string(event.Canonical) != c.Canonical {
				t.Fatalf("canonical\ngot  %s\nwant %s", event.Canonical, c.Canonical)
			}
			if event.ContentHash != c.SHA256 {
				t.Fatalf("hash %s, want %s", event.ContentHash, c.SHA256)
			}
		})
	}
}

func TestFormatCharactersMatchTheSharedList(t *testing.T) {
	var shared struct {
		UnicodeVersion string      `json:"unicodeVersion"`
		Ranges         [][2]string `json:"ranges"`
	}
	readShared(t, "data/format-characters.json", &shared)
	var want [][2]rune
	for _, r := range shared.Ranges {
		var first, last rune
		fmt.Sscanf(r[0], "%X", &first)
		fmt.Sscanf(r[1], "%X", &last)
		want = append(want, [2]rune{first, last})
	}
	if shared.UnicodeVersion != formatCharactersUnicodeVersion || !reflect.DeepEqual(want, formatCharacters) {
		t.Fatalf("formatcharacters.go is out of date with the shared list (Unicode %s). Replace its table with:\n%v",
			shared.UnicodeVersion, want)
	}
}
