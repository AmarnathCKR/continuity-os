//go:build integration

package ingest_test

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/AmarnathCKR/continuity-os/services/ingestion-gateway/internal/config"
	"github.com/AmarnathCKR/continuity-os/services/ingestion-gateway/internal/credential"
	"github.com/AmarnathCKR/continuity-os/services/ingestion-gateway/internal/database"
	"github.com/AmarnathCKR/continuity-os/services/ingestion-gateway/internal/envelope"
	"github.com/AmarnathCKR/continuity-os/services/ingestion-gateway/internal/gateway"
	"github.com/AmarnathCKR/continuity-os/services/ingestion-gateway/internal/ingest"
	"github.com/AmarnathCKR/continuity-os/services/ingestion-gateway/internal/testdb"
	"github.com/jackc/pgx/v5"
)

// storageConfig has every limit at the maximum config.Load allows, so the fuzzer reaches the largest
// events any deployment can accept.
var storageConfig = config.Config{
	MaxEventBytes: 1 << 20, MaxBatchBytes: 1 << 20, MaxBatchEvents: 1000, AllowedClockSkewSeconds: 86_400,
	CredentialEventsPerMinute: 1_000_000, OrganizationEventsPerMinute: 1_000_000,
	CredentialBytesPerMinute: 16 << 30, OrganizationBytesPerMinute: 16 << 30, GatewayBytesPerMinute: 16 << 30,
}

// storageReceivedAt is the receipt time of the shared fixtures, whose event times are relative to it.
var storageReceivedAt = time.Date(2026, 12, 21, 12, 0, 0, 0, time.UTC)

// storageHarness is one test process's credential and connections. Fuzz workers are separate processes,
// so each gets an organization of its own and they never see each other's rows.
type storageHarness struct {
	scope      testdb.Scope
	tokenHash  string
	credential credential.Credential
	validation envelope.Input
	store      *database.Store
	// The superuser, to read rows back past row-level security and the ingest role's column grants.
	admin *pgx.Conn
}

func newStorageHarness(f *testing.F) *storageHarness {
	f.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	db := testdb.Get(f)
	h := &storageHarness{scope: db.CreateScope(f), tokenHash: testdb.Random(32)}
	db.CreateCredential(f, h.scope, h.tokenHash, testdb.CredentialOptions{})

	var err error
	if h.store, err = database.Open(db.IngestURL, 1); err != nil {
		f.Fatal(err)
	}
	f.Cleanup(h.store.Close)
	if h.admin, err = pgx.Connect(ctx, db.AdminURL); err != nil {
		f.Fatal(err)
	}
	f.Cleanup(func() { _ = h.admin.Close(context.Background()) })

	found, err := h.store.FindCredential(ctx, h.tokenHash)
	if err != nil || found == nil {
		f.Fatalf("finding the credential: %+v, %v", found, err)
	}
	h.credential = *found
	scope, err := h.store.LoadScope(ctx, h.credential)
	if err != nil {
		f.Fatal(err)
	}
	h.validation = envelope.Input{
		Scope: envelope.Scope{
			TenantID: found.TenantID, ProjectID: scope.ProjectID, SystemID: scope.SystemID,
			EnvironmentID: found.EnvironmentID, ServiceID: found.ServiceID, LinkedServiceIDs: scope.LinkedServiceIDs,
		},
		ReceivedAt: storageReceivedAt,
		Limits: envelope.Limits{
			MaxEventBytes: storageConfig.MaxEventBytes, MaxBatchEvents: storageConfig.MaxBatchEvents,
			MaxBatchBytes:           int(storageConfig.MaxBatchBytes),
			AllowedClockSkewSeconds: storageConfig.AllowedClockSkewSeconds,
		},
	}
	return h
}

// FuzzAcceptedEventsAreStored proves that PostgreSQL stores whatever the validator passes. A value that
// only the database refuses, such as one a column's CHECK or jsonb rejects, would fail the whole batch
// with a 503 that the producer retries for good.
func FuzzAcceptedEventsAreStored(f *testing.F) {
	h := newStorageHarness(f)
	// Every seed is meant to be valid, so one that is refused is a mistake in the seed or a bug.
	names := map[string]string{}
	seed := func(name, event string) {
		names[event] = name
		f.Add([]byte(event))
	}
	addFixtureSeeds(f, h.scope, seed)
	addEdgeSeeds(f, h.scope, seed)

	f.Fuzz(func(t *testing.T, event []byte) {
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		body := `{"events":[` + string(event) + `]}`

		// A new Ingester has full buckets, so the limits never refuse.
		ingester, err := ingest.New(ingest.Options{Config: storageConfig, Store: h.store})
		if err != nil {
			t.Fatal(err)
		}
		result, err := ingester.Ingest(ctx, gateway.IngestRequest{
			RequestID: "fuzz", Credential: h.credential, TokenHash: h.tokenHash, ReceivedAt: storageReceivedAt,
			Body: strings.NewReader(body), ContentLength: int64(len(body)),
		})
		name, isSeed := names[string(event)]
		if err != nil {
			var refused *gateway.Error
			if !errors.As(err, &refused) ||
				refused.Code != gateway.CodeInvalidRequest && refused.Code != gateway.CodePayloadTooLarge {
				t.Fatalf("got %v, want a stored event or a malformed request", err)
			}
			if isSeed {
				t.Fatalf("seed %q is a malformed request: %v", name, err)
			}
			return
		}
		response, ok := result.(ingest.Response)
		if !ok {
			t.Fatalf("got a %T, want an ingest.Response", result)
		}
		if isSeed && (len(response.Items) != 1 || response.Accepted != 1) {
			t.Fatalf("seed %q was not accepted: %+v", name, describeItems(response.Items))
		}
		// Rows are removed after each input, so an identity that repeats between inputs is stored and
		// checked again rather than reported as a duplicate or a conflict.
		defer h.deleteRows(t)

		validated, err := envelope.ValidateRequest([]byte(body), h.validation)
		if err != nil || len(validated) != len(response.Items) {
			t.Fatalf("validating again: %d results for %d items, %v", len(validated), len(response.Items), err)
		}
		accepted := 0
		for i, item := range response.Items {
			// An input can hold several events, such as `{...},{...}`, so repeats within it are possible.
			if want := map[envelope.Status]string{
				envelope.Valid: "accepted", envelope.Duplicate: "duplicate", envelope.Rejected: "rejected",
			}[validated[i].Status]; item.Status != want {
				t.Fatalf("item %d is %s %s, but validation says %s", i, item.Status, item.Code, validated[i].Status)
			}
			if item.Status == "accepted" {
				accepted++
				h.checkStored(ctx, t, item.RecordID, validated[i].Event)
			}
		}
		var stored int
		if err := h.admin.QueryRow(ctx, `SELECT count(*) FROM continuityos.event_inbox WHERE tenant_id = $1`,
			h.scope.TenantID).Scan(&stored); err != nil {
			t.Fatal(err)
		}
		if stored != accepted {
			t.Fatalf("%d rows for %d accepted events", stored, accepted)
		}
	})
}

// checkStored compares a stored row with the validated event it came from.
func (h *storageHarness) checkStored(ctx context.Context, t *testing.T, recordID string, e *envelope.Event) {
	t.Helper()
	type row struct {
		eventID, source, eventType, correlationID, sequence, serviceID, eventTime string
		dataEqual, attributesEqual                                                bool
		queued                                                                    int
	}
	var got row
	// The parameters are sent as text and cast by PostgreSQL, so data is compared as jsonb. The event's
	// time is formatted by PostgreSQL, so it does not pass through the driver's encoding both ways.
	err := h.admin.QueryRow(ctx, `
SELECT event_id, source, type, correlation_id, coalesce(sequence, ''), coalesce(service_id::text, ''),
  to_char(event_time AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
  data = $3::text::jsonb, envelope = $4::text::jsonb,
  (SELECT count(*) FROM continuityos.event_outbox AS o WHERE o.record_id = i.id AND o.tenant_id = i.tenant_id)
FROM continuityos.event_inbox AS i WHERE tenant_id = $1 AND id = $2`,
		h.scope.TenantID, recordID, string(e.Data), string(e.Attributes)).
		Scan(&got.eventID, &got.source, &got.eventType, &got.correlationID, &got.sequence, &got.serviceID,
			&got.eventTime, &got.dataEqual, &got.attributesEqual, &got.queued)
	if err != nil {
		t.Fatalf("reading record %s back: %v", recordID, err)
	}
	want := row{
		eventID: e.ID, source: e.Source, eventType: e.Type, correlationID: e.CorrelationID, sequence: e.Sequence,
		serviceID: e.ServiceID, eventTime: e.TimeText, dataEqual: true, attributesEqual: true, queued: 1,
	}
	if got != want {
		t.Fatalf("stored %+q\nwant   %+q", fmt.Sprintf("%+v", got), fmt.Sprintf("%+v", want))
	}
}

func (h *storageHarness) deleteRows(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	for _, table := range []string{"event_outbox", "event_inbox"} {
		if _, err := h.admin.Exec(ctx, "DELETE FROM continuityos."+table+" WHERE tenant_id = $1",
			h.scope.TenantID); err != nil {
			t.Fatalf("deleting from %s: %v", table, err)
		}
	}
}

// describeItems writes items without the pointers %+v would print.
func describeItems(items []ingest.Item) string {
	encoded, _ := json.Marshal(items)
	return string(encoded)
}

// addFixtureSeeds adds every valid event of the shared fixtures, byte for byte apart from the scope.
func addFixtureSeeds(f *testing.F, scope testdb.Scope, seed func(name, event string)) {
	f.Helper()
	contents, err := os.ReadFile("../../../../packages/event-schema/fixtures/events.json")
	if err != nil {
		f.Fatal(err)
	}
	var fixtures struct {
		Context struct {
			Scope struct {
				TenantID, ProjectID, SystemID, EnvironmentID string
				LinkedServiceIDs                             []string
			}
		}
		Cases []struct {
			Name   string
			Raw    *string
			Event  json.RawMessage
			Expect struct{ Status string }
		}
	}
	if err := json.Unmarshal(contents, &fixtures); err != nil {
		f.Fatal(err)
	}
	from := fixtures.Context.Scope
	pairs := []string{
		from.TenantID, scope.TenantID, from.ProjectID, scope.ProjectID, from.SystemID, scope.SystemID,
		from.EnvironmentID, scope.EnvironmentID,
	}
	for _, service := range from.LinkedServiceIDs {
		pairs = append(pairs, service, scope.ServiceID)
	}
	if slices.Contains(pairs, "") || len(from.LinkedServiceIDs) == 0 {
		f.Fatal("the fixtures' scope is incomplete: has events.json changed shape?")
	}
	ours := strings.NewReplacer(pairs...)
	added := 0
	for _, c := range fixtures.Cases {
		if c.Expect.Status != "valid" {
			continue
		}
		event := string(c.Event)
		if c.Raw != nil {
			event = *c.Raw
		}
		seed("fixture: "+c.Name, ours.Replace(event))
		added++
	}
	if added < 40 {
		f.Fatalf("only %d valid fixtures: is the file being read?", added)
	}
}

// addEdgeSeeds adds events at the edges of what validation allows and PostgreSQL might not.
func addEdgeSeeds(f *testing.F, scope testdb.Scope, seed func(name, event string)) {
	f.Helper()
	// build returns an event whose attributes are given as pairs of a name and a JSON value. They replace
	// the required attributes' defaults or are added.
	build := func(attributes ...string) string {
		members := []string{
			"specversion", `"1.0"`, "id", `"edge"`, "source", `"/edge"`, "type", `"edge.case"`,
			"time", `"2026-12-21T11:59:30Z"`, "correlationid", `"c-1"`, "data", `{}`,
		}
		for i := 0; i < len(attributes); i += 2 {
			replaced := false
			for j := 0; j < len(members); j += 2 {
				if members[j] == attributes[i] {
					members[j+1], replaced = attributes[i+1], true
				}
			}
			if !replaced {
				members = append(members, attributes[i], attributes[i+1])
			}
		}
		var b strings.Builder
		for i := 0; i < len(members); i += 2 {
			if i > 0 {
				b.WriteByte(',')
			}
			fmt.Fprintf(&b, `"%s":%s`, members[i], members[i+1])
		}
		return "{" + b.String() + "}"
	}

	// Characters. PostgreSQL's text and jsonb refuse only U+0000, which validation refuses too.
	const astral, combining = "\U0001F600\U00020000\U0010FFFF", "e\u0301\u0327 \u1100\u1161\u11A8"
	var c0Escapes, c1 strings.Builder
	for c := 1; c < 0x20; c++ {
		fmt.Fprintf(&c0Escapes, `\u%04x`, c)
	}
	for c := rune(0x7f); c <= 0x9f; c++ {
		c1.WriteRune(c)
	}
	for _, c := range []struct{ name, text string }{
		{"astral characters", astral},
		{"escaped astral characters", `\ud83d\ude00\uD840\uDC00\udbff\udfff`},
		{"combining characters", combining},
		{"C0 escapes", c0Escapes.String()},
		{"short escapes", `\b\t\n\f\r\"\\\/`},
		{"line and paragraph separators", "\u2028\u2029"},
		{"escaped line and paragraph separators", `\u2028\u2029`},
		{"noncharacters", "\uFFFF\uFFFE\uFDD0"},
		{"escaped noncharacters", `\uffff\ufffe`},
		{"DEL and C1", c1.String()},
	} {
		// As a value and as a member name, which jsonb stores and compares separately.
		seed(c.name+" in data", build("data", `{"v":"`+c.text+`","`+c.text+`":1}`))
	}
	seed("astral and combining characters in attributes", build("id", `"`+astral+combining+`"`,
		"correlationid", `"`+combining+astral+`"`, "subject", `"`+astral+`"`, "ext", `"`+combining+`"`))
	seed("an empty member name", build("data", `{"":{"":""}}`))

	// Numbers, which jsonb stores as numeric.
	for _, number := range []string{
		strings.Repeat("9", 32), "-" + strings.Repeat("9", 31), "0." + strings.Repeat("0", 29) + "1",
		"9." + strings.Repeat("9", 27) + "e20", "9." + strings.Repeat("9", 26) + "e-20",
		"1e20", "1E+20", "1e-20", "1e0000020", "-0", "-0.0", "0e0", "-0e-20", "0.0",
	} {
		if len(number) > 32 {
			f.Fatalf("%s has %d characters, which validation refuses", number, len(number))
		}
		seed("number "+number, build("data", `{"n":`+number+`,"a":[`+number+`]}`))
	}

	// The event is depth 1 and data depth 2, so data may open 31 containers.
	seed("objects to depth 32", build("data", strings.Repeat(`{"a":`, 30)+`{}`+strings.Repeat(`}`, 30)))
	seed("arrays to depth 32", build("data", `{"a":`+strings.Repeat(`[`, 30)+strings.Repeat(`]`, 30)+`}`))

	// Lengths count code points, so these are up to 4 times as many bytes, and the identity and
	// correlation indexes limit an entry's bytes.
	long := func(n int) string { return `"` + strings.Repeat("\U0001F600", n) + `"` }
	seed("the longest attributes", build("id", long(128), "source", `"/`+strings.Repeat("s", 255)+`"`,
		"type", `"a.`+strings.Repeat("b", 126)+`"`, "correlationid", long(128), "causationid", long(128),
		"sequence", long(128), "subject", long(256), "tracestate", long(512),
		"dataschema", `"urn:`+strings.Repeat("d", 508)+`"`, "ext", long(256),
		"serviceid", `"`+scope.ServiceID+`"`))

	for _, eventTime := range []string{
		"0001-01-01T00:00:00Z", "0001-01-01T23:59:00+23:59", "0001-01-01T00:00:00-23:59",
		"0004-02-29T12:00:00Z", "2000-02-29T23:59:59Z", "2024-02-29T00:00:00+05:30",
		"2026-12-21T11:59:59+23:59", "1969-12-31T23:59:59.999999Z",
	} {
		seed("time "+eventTime, build("time", `"`+eventTime+`"`))
	}
	for digits := 1; digits <= 9; digits++ {
		seed(fmt.Sprintf("a fraction of %d digits", digits),
			build("time", `"2026-12-21T11:59:30.`+"987654321"[:digits]+`Z"`))
	}

	for _, sequence := range []string{"0", "2147483647", `"2147483648"`} {
		seed("sequence "+sequence, build("sequence", sequence))
	}
	for _, value := range []string{"true", "false", "-2147483648", "2147483647", "-0", `""`} {
		seed("extension "+value, build("ext", value))
	}

	// The default INGEST_MAX_EVENT_BYTES, in one string and in as many values as fit.
	const size = 256 << 10
	empty := len(build("data", `{"v":""}`))
	seed("a 256 KiB string", build("data", `{"v":"`+strings.Repeat("x", size-empty)+`"}`))
	seed("256 KiB of numbers", build("data", `{"v":[0`+strings.Repeat(",0", (size-empty)/2-1)+`]}`))
}
