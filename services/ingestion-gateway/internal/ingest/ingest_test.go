package ingest

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"os"
	"reflect"
	"regexp"
	"slices"
	"strings"
	"testing"
	"testing/iotest"
	"time"

	"github.com/AmarnathCKR/continuity-os/services/ingestion-gateway/internal/config"
	"github.com/AmarnathCKR/continuity-os/services/ingestion-gateway/internal/credential"
	"github.com/AmarnathCKR/continuity-os/services/ingestion-gateway/internal/database"
	"github.com/AmarnathCKR/continuity-os/services/ingestion-gateway/internal/gateway"
	"github.com/AmarnathCKR/continuity-os/services/internal/platform/postgres"
	"go.opentelemetry.io/otel/attribute"
	sdkmetric "go.opentelemetry.io/otel/sdk/metric"
	"go.opentelemetry.io/otel/sdk/metric/metricdata"
)

const (
	testRequestID = "0194f1a2-0000-7000-8000-000000000001"
	projectID     = "0194f1a2-0000-7000-8000-000000000002"
	systemID      = "0194f1a2-0000-7000-8000-000000000003"
	environmentID = "0194f1a2-0000-7000-8000-000000000004"
	serviceID     = "0194f1a2-0000-7000-8000-000000000005"
	testTokenHash = "the-token-hash"
	// High enough that a test reaches only the limits it sets.
	unlimited = 1_000_000_000
)

// Two credentials of organization 1, and one each of organizations 2 and 3.
var (
	credA1 = newCredential(1, 1)
	credA2 = newCredential(2, 1)
	credB  = newCredential(3, 2)
	credC  = newCredential(4, 3)
)

func newCredential(id, organization int) credential.Credential {
	return credential.Credential{
		ID:            fmt.Sprintf("0194f1a2-0000-7000-8000-0000000001%02d", id),
		TenantID:      fmt.Sprintf("0194f1a2-0000-7000-8000-0000000002%02d", organization),
		EnvironmentID: environmentID,
		CanWrite:      true,
	}
}

type clock struct{ now time.Time }

func (c *clock) Now() time.Time          { return c.now }
func (c *clock) Advance(d time.Duration) { c.now = c.now.Add(d) }

// fakeStore accepts every event unless told otherwise, and records the batches written.
type fakeStore struct {
	loadErr, writeErr error
	// The outcome for an event ID. Accepted if absent.
	outcomes map[string]database.StoredStatus
	batches  []database.Batch
	records  int
}

func testScope() database.Scope {
	return database.Scope{ProjectID: projectID, SystemID: systemID, LinkedServiceIDs: []string{serviceID}}
}

func (s *fakeStore) LoadScope(context.Context, credential.Credential) (database.Scope, error) {
	if s.loadErr != nil {
		return database.Scope{}, s.loadErr
	}
	return testScope(), nil
}

func (s *fakeStore) Write(_ context.Context, b database.Batch) ([]database.Stored, error) {
	s.batches = append(s.batches, b)
	if s.writeErr != nil {
		return nil, s.writeErr
	}
	stored := make([]database.Stored, len(b.Events))
	for i, e := range b.Events {
		stored[i].Status = database.Accepted
		if status, found := s.outcomes[e.EventID]; found {
			stored[i].Status = status
		}
		if stored[i].Status == database.Accepted || stored[i].Status == database.Duplicate {
			s.records++
			stored[i].RecordID = recordID(s.records)
		}
	}
	return stored, nil
}

// recordID is the ID the fake store gives the nth event it stores.
func recordID(n int) string { return fmt.Sprintf("0194f1a2-0000-7000-9000-%012d", n) }

type harness struct {
	t      *testing.T
	g      *Ingester
	store  *fakeStore
	clock  *clock
	reader *sdkmetric.ManualReader
}

// newHarness returns an Ingester without limits, except those configure sets.
func newHarness(t *testing.T, configure func(*config.Config)) *harness {
	t.Helper()
	h := &harness{t: t, store: &fakeStore{}, reader: sdkmetric.NewManualReader(),
		clock: &clock{now: time.Date(2026, 1, 2, 3, 4, 5, 0, time.UTC)}}
	cfg := config.Config{
		MaxBatchBytes: 1_048_576, MaxEventBytes: 262_144, MaxBatchEvents: 100, AllowedClockSkewSeconds: 300,
		CredentialEventsPerMinute: unlimited, CredentialBytesPerMinute: unlimited,
		OrganizationEventsPerMinute: unlimited, OrganizationBytesPerMinute: unlimited,
		GatewayBytesPerMinute: unlimited,
	}
	if configure != nil {
		configure(&cfg)
	}
	provider := sdkmetric.NewMeterProvider(sdkmetric.WithReader(h.reader))
	g, err := New(Options{Config: cfg, Store: h.store, Meter: provider.Meter("test"), Now: h.clock.Now})
	if err != nil {
		t.Fatal(err)
	}
	h.g = g
	return h
}

func (h *harness) request(c credential.Credential, body io.Reader, length int) gateway.IngestRequest {
	return gateway.IngestRequest{RequestID: testRequestID, Credential: c, TokenHash: testTokenHash,
		ReceivedAt: h.clock.Now(), Body: body, ContentLength: int64(length)}
}

func (h *harness) send(c credential.Credential, body string) (Response, error) {
	h.t.Helper()
	result, err := h.g.Ingest(context.Background(), h.request(c, strings.NewReader(body), len(body)))
	if err != nil {
		if result != nil {
			h.t.Fatalf("a failed request also returned a result: %+v", result)
		}
		return Response{}, err
	}
	return result.(Response), nil
}

func (h *harness) mustSend(c credential.Credential, body string) Response {
	h.t.Helper()
	response, err := h.send(c, body)
	if err != nil {
		h.t.Fatalf("refused: %v", err)
	}
	return response
}

// unread fails the test when the body is read.
type unread struct{ t *testing.T }

func (u unread) Read([]byte) (int, error) {
	u.t.Error("the body was read")
	return 0, io.EOF
}

// sendUnread sends a request that must be refused before its body is read.
func (h *harness) sendUnread(c credential.Credential, length int) error {
	h.t.Helper()
	_, err := h.g.Ingest(context.Background(), h.request(c, unread{h.t}, length))
	return err
}

func wantError(t *testing.T, err error, code gateway.Code, cause string) *gateway.Error {
	t.Helper()
	var gatewayErr *gateway.Error
	if !errors.As(err, &gatewayErr) {
		t.Fatalf("got %v, want %s: %s", err, code, cause)
	}
	if gatewayErr.Code != code || gatewayErr.Cause != cause {
		t.Fatalf("got %v, want %s: %s", gatewayErr, code, cause)
	}
	return gatewayErr
}

func wantLimited(t *testing.T, err error, cause string) time.Duration {
	t.Helper()
	wait := wantError(t, err, gateway.CodeRateLimited, cause).RetryAfter
	if wait <= 0 {
		t.Fatalf("%s: RetryAfter is %v, want it positive", cause, wait)
	}
	return wait
}

// event is a valid event. extra is more members, such as `"sequence":1`.
func event(id string, extra ...string) string {
	return "{" + strings.Join(append([]string{
		`"specversion":"1.0"`, `"id":"` + id + `"`, `"source":"/checkout"`, `"type":"order.created"`,
		`"time":"2026-01-02T03:04:05Z"`, `"correlationid":"c-1"`, `"data":{"n":1}`,
	}, extra...), ",") + "}"
}

func bodyOf(events ...string) string { return `{"events":[` + strings.Join(events, ",") + `]}` }

// events is a body of n different valid events.
func events(n int) string {
	list := make([]string, n)
	for i := range list {
		list[i] = event(fmt.Sprintf("e-%d", i))
	}
	return bodyOf(list...)
}

// sized is a body of one valid event, padded with white space to exactly n bytes.
func sized(n int) string {
	body := events(1)
	return body + strings.Repeat(" ", n-len(body))
}

// limit describes one of the five limits, so each test can treat them alike.
type limit struct {
	name  string
	set   func(c *config.Config, perMinute int)
	bytes bool
}

var limits = []limit{
	{"credential_events", func(c *config.Config, n int) { c.CredentialEventsPerMinute = n }, false},
	{"organization_events", func(c *config.Config, n int) { c.OrganizationEventsPerMinute = n }, false},
	{"credential_bytes", func(c *config.Config, n int) { c.CredentialBytesPerMinute = n }, true},
	{"organization_bytes", func(c *config.Config, n int) { c.OrganizationBytesPerMinute = n }, true},
	{"gateway_bytes", func(c *config.Config, n int) { c.GatewayBytesPerMinute = n }, true},
}

// scale is how many units stand for one in a test: a byte limit needs room for a whole event.
func (l limit) scale() int {
	if l.bytes {
		return 100
	}
	return 1
}

// body uses n scaled units of the limit.
func (l limit) body(n int) string {
	if l.bytes {
		return sized(n * l.scale())
	}
	return events(n)
}

func TestEachLimitRefusesAtItsThreshold(t *testing.T) {
	for _, l := range limits {
		t.Run(l.name, func(t *testing.T) {
			// 60 a minute refills exactly one a second.
			h := newHarness(t, func(c *config.Config) { l.set(c, 60*l.scale()) })
			h.mustSend(credA1, l.body(40))

			// 20 are left. Bytes are refused from Content-Length alone; events need the parsed body.
			var err error
			if l.bytes {
				err = h.sendUnread(credA1, 30*l.scale())
			} else {
				_, err = h.send(credA1, l.body(30))
			}
			if wait := wantLimited(t, err, l.name); wait != 10*time.Second {
				t.Errorf("RetryAfter is %v, want 10s for the 10 missing", wait)
			}
			if len(h.store.batches) != 1 {
				t.Fatalf("a refused request was written: %d batches", len(h.store.batches))
			}

			// Exactly what is left is still there, so the refusal took nothing.
			h.mustSend(credA1, l.body(20))
			err = h.sendUnread(credA1, 10*l.scale())
			wantLimited(t, err, l.name)

			// Waiting as told is enough.
			h.clock.Advance(wantLimited(t, h.sendUnread(credA1, 30*l.scale()), l.name))
			if l.bytes {
				h.mustSend(credA1, l.body(30))
			} else {
				h.mustSend(credA1, l.body(1))
			}
			if len(h.store.batches) != 3 {
				t.Fatalf("%d batches written, want 3", len(h.store.batches))
			}
		})
	}
}

// A later limit's refusal gives back what the earlier ones took. Without that, the last request of each
// case would be refused, since the clock never moves.
func TestARefusalReturnsTheUnitsOfOtherLimits(t *testing.T) {
	t.Run("organization_events returns credential_events", func(t *testing.T) {
		h := newHarness(t, func(c *config.Config) {
			c.CredentialEventsPerMinute, c.OrganizationEventsPerMinute = 30, 50
		})
		h.mustSend(credA1, events(30))
		_, err := h.send(credA2, events(30))
		wantLimited(t, err, "organization_events")
		h.mustSend(credA2, events(20))
	})
	t.Run("organization_bytes returns credential_bytes", func(t *testing.T) {
		h := newHarness(t, func(c *config.Config) {
			c.CredentialBytesPerMinute, c.OrganizationBytesPerMinute = 3000, 5000
		})
		h.mustSend(credA1, sized(3000))
		wantLimited(t, h.sendUnread(credA2, 3000), "organization_bytes")
		h.mustSend(credA2, sized(2000))
	})
	for _, own := range limits[2:4] {
		t.Run("gateway_bytes returns "+own.name, func(t *testing.T) {
			h := newHarness(t, func(c *config.Config) {
				own.set(c, 3000)
				c.GatewayBytesPerMinute = 5000
			})
			h.mustSend(credA1, sized(3000))
			wantLimited(t, h.sendUnread(credB, 3000), "gateway_bytes")
			h.mustSend(credB, sized(2000))
		})
	}
}

func TestCredentialsShareOnlyTheirOrganizationsLimit(t *testing.T) {
	for _, unit := range []struct {
		name                     string
		credential, organization limit
	}{
		{"events", limits[0], limits[1]},
		{"bytes", limits[2], limits[3]},
	} {
		t.Run(unit.name, func(t *testing.T) {
			own, shared := unit.credential, unit.organization
			h := newHarness(t, func(c *config.Config) {
				own.set(c, 30*own.scale())
				shared.set(c, 50*shared.scale())
			})
			h.mustSend(credA1, own.body(30))
			wantLimited(t, h.sendUnread(credA1, 1000), own.name)
			// The second credential has its own limit, but only 20 of the organization's are left.
			h.mustSend(credA2, own.body(20))
			wantLimited(t, h.sendUnread(credA2, 1000), shared.name)
			// Another organization is not affected.
			h.mustSend(credB, own.body(30))
		})
	}
}

func TestOrganizationsShareTheGatewaysBytes(t *testing.T) {
	h := newHarness(t, func(c *config.Config) { c.GatewayBytesPerMinute = 5000 })
	h.mustSend(credA1, sized(5000))
	wantLimited(t, h.sendUnread(credB, 1000), "gateway_bytes")
}

// ADR-0008, section 3: a few organizations cannot use up the gateway for everyone.
func TestTwoFloodingOrganizationsCannotRefuseAnActiveThird(t *testing.T) {
	h := newHarness(t, func(c *config.Config) { c.GatewayBytesPerMinute = 10_000 })
	h.mustSend(credC, sized(500))
	refused := map[string]bool{}
	for range 40 {
		for _, c := range []credential.Credential{credA1, credB} {
			if _, err := h.send(c, sized(500)); err != nil {
				wantLimited(t, err, "gateway_bytes")
				refused[c.TenantID] = true
			}
		}
	}
	if len(refused) != 2 {
		t.Fatalf("%d flooding organizations were refused, want both", len(refused))
	}
	for i := range 4 {
		if _, err := h.send(credC, sized(500)); err != nil {
			t.Fatalf("request %d of the third organization was refused: %v", i, err)
		}
	}
}

func TestEverySubmittedEventCounts(t *testing.T) {
	for _, kind := range []struct {
		name     string
		body     string
		outcomes map[string]database.StoredStatus
		want     Response
	}{
		{"rejected by validation", bodyOf("1", "2", "3", "4"), nil, Response{Rejected: 4}},
		{"repeats in the request", bodyOf(event("a"), event("a"), event("a"), event("a")), nil,
			Response{Accepted: 1, Duplicates: 3}},
		{"already stored", bodyOf(event("a"), event("b"), event("c"), event("d")),
			map[string]database.StoredStatus{"a": database.Duplicate, "b": database.Duplicate,
				"c": database.Conflict, "d": database.UnknownService},
			Response{Duplicates: 2, Rejected: 2}},
	} {
		for _, l := range limits[:2] {
			t.Run(kind.name+"/"+l.name, func(t *testing.T) {
				h := newHarness(t, func(c *config.Config) { l.set(c, 4) })
				h.store.outcomes = kind.outcomes
				got := h.mustSend(credA1, kind.body)
				if got.Accepted != kind.want.Accepted || got.Duplicates != kind.want.Duplicates ||
					got.Rejected != kind.want.Rejected {
					t.Fatalf("got %+v, want the counts of %+v", got, kind.want)
				}
				wantLimited(t, h.sendUnread(credA1, 1000), l.name)
			})
		}
	}
}

func TestABodyThatCannotBeRead(t *testing.T) {
	ended, cancel := context.WithCancel(context.Background())
	cancel()
	partial := func(err error) io.Reader {
		return io.MultiReader(strings.NewReader(`{"events":[`), iotest.ErrReader(err))
	}
	for _, c := range []struct {
		name  string
		ctx   context.Context
		body  io.Reader
		code  gateway.Code
		cause string
	}{
		{"shorter than Content-Length", context.Background(), strings.NewReader(events(1)),
			gateway.CodeInvalidRequest, "short_body"},
		{"empty", context.Background(), strings.NewReader(""), gateway.CodeInvalidRequest, "short_body"},
		{"read deadline", context.Background(), partial(os.ErrDeadlineExceeded),
			gateway.CodeUnavailable, "body_timeout"},
		{"wrapped read deadline", context.Background(), partial(fmt.Errorf("read tcp: %w", os.ErrDeadlineExceeded)),
			gateway.CodeUnavailable, "body_timeout"},
		{"ended context", ended, partial(errors.New("connection closed")), gateway.CodeUnavailable, "body_timeout"},
	} {
		t.Run(c.name, func(t *testing.T) {
			h := newHarness(t, nil)
			_, err := h.g.Ingest(c.ctx, h.request(credA1, c.body, 1000))
			wantError(t, err, c.code, c.cause)
			if len(h.store.batches) != 0 {
				t.Fatal("something was written")
			}
		})
	}
}

func TestAnInvalidBodyIsRefusedWhole(t *testing.T) {
	h := newHarness(t, func(c *config.Config) { c.MaxBatchBytes = 1000 })
	_, err := h.send(credA1, `{"events":[]}`)
	if e := wantError(t, err, gateway.CodeInvalidRequest, "invalid_body"); e.Message == "" {
		t.Error("the error does not say what is wrong")
	}
	_, err = h.send(credA1, sized(1001))
	wantError(t, err, gateway.CodePayloadTooLarge, "invalid_body")
	if len(h.store.batches) != 0 {
		t.Fatal("something was written")
	}
}

// Bytes were sent whatever became of the request, so all three byte limits keep them.
func TestBytesStayChargedOnceTheBodyIsRead(t *testing.T) {
	unavailable := fmt.Errorf("down: %w", postgres.ErrUnavailable)
	for _, c := range []struct {
		name  string
		setup func(*harness)
		body  io.Reader
	}{
		{"accepted", func(*harness) {}, strings.NewReader(sized(1000))},
		{"short body", func(*harness) {}, strings.NewReader("{")},
		{"timeout", func(*harness) {}, iotest.ErrReader(os.ErrDeadlineExceeded)},
		{"not JSON", func(*harness) {}, strings.NewReader(strings.Repeat("x", 1000))},
		{"scope inactive", func(h *harness) { h.store.loadErr = database.ErrScopeInactive },
			strings.NewReader(sized(1000))},
		{"write failed", func(h *harness) { h.store.writeErr = unavailable }, strings.NewReader(sized(1000))},
	} {
		// Three senders, each stopped by a different one of the three limits.
		t.Run(c.name, func(t *testing.T) {
			h := newHarness(t, func(cfg *config.Config) {
				cfg.CredentialBytesPerMinute = 1000
				cfg.OrganizationBytesPerMinute = 1000
				cfg.GatewayBytesPerMinute = 1000
			})
			c.setup(h)
			_, _ = h.g.Ingest(context.Background(), h.request(credA1, c.body, 1000))
			wantLimited(t, h.sendUnread(credA1, 1000), "credential_bytes")
			wantLimited(t, h.sendUnread(credA2, 1000), "organization_bytes")
			wantLimited(t, h.sendUnread(credB, 1000), "gateway_bytes")
		})
	}

	t.Run("refused by an event limit", func(t *testing.T) {
		h := newHarness(t, func(cfg *config.Config) {
			cfg.CredentialEventsPerMinute = 1
			cfg.CredentialBytesPerMinute = 1000
		})
		body := events(2)
		body += strings.Repeat(" ", 1000-len(body))
		_, err := h.send(credA1, body)
		wantLimited(t, err, "credential_events")
		wantLimited(t, h.sendUnread(credA1, 1000), "credential_bytes")
	})
}

func TestStoreFailures(t *testing.T) {
	unavailable := fmt.Errorf("the database: %w", postgres.ErrUnavailable)
	inactive := fmt.Errorf("the scope: %w", database.ErrScopeInactive)
	for _, c := range []struct {
		name              string
		loadErr, writeErr error
		// Nil when the store's error is passed through.
		want *gateway.Error
	}{
		{"LoadScope: inactive", inactive, nil, &gateway.Error{Code: gateway.CodeScopeInactive, Cause: "scope_inactive"}},
		{"LoadScope: unavailable", unavailable, nil, nil},
		{"Write: inactive", nil, inactive, &gateway.Error{Code: gateway.CodeScopeInactive, Cause: "scope_inactive"}},
		{"Write: revoked", nil, &database.CredentialRefusedError{Refusal: "credential_revoked"},
			&gateway.Error{Code: gateway.CodeUnauthenticated, Cause: "credential_revoked"}},
		{"Write: expired", nil, &database.CredentialRefusedError{Refusal: "credential_expired"},
			&gateway.Error{Code: gateway.CodeUnauthenticated, Cause: "credential_expired"}},
		{"Write: unavailable", nil, unavailable, nil},
	} {
		t.Run(c.name, func(t *testing.T) {
			h := newHarness(t, nil)
			h.store.loadErr, h.store.writeErr = c.loadErr, c.writeErr
			_, err := h.send(credA1, events(1))
			if c.want != nil {
				wantError(t, err, c.want.Code, c.want.Cause)
			} else {
				var gatewayErr *gateway.Error
				if !errors.Is(err, postgres.ErrUnavailable) || errors.As(err, &gatewayErr) {
					t.Fatalf("got %v, want the store's own error", err)
				}
			}
			if c.loadErr != nil && len(h.store.batches) != 0 {
				t.Fatal("written although the scope could not be loaded")
			}
		})
	}
}

func TestNothingIsWrittenWithoutAValidEvent(t *testing.T) {
	h := newHarness(t, nil)
	if got := h.mustSend(credA1, bodyOf("1", "{}")); got.Rejected != 2 || len(got.Items) != 2 {
		t.Fatalf("got %+v, want two rejections", got)
	}
	if len(h.store.batches) != 0 {
		t.Fatal("Write was called without a valid event")
	}
}

func TestTheBatchHoldsOnlyValidEventsAndTheirContext(t *testing.T) {
	const traceparent = "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01"
	h := newHarness(t, nil)
	receivedAt := h.clock.Now()
	h.mustSend(credA1, bodyOf(
		"1",
		event("a", `"serviceid":"`+serviceID+`"`, `"causationid":"cause-1"`, `"traceparent":"`+traceparent+`"`,
			`"sequence":"7"`),
		event("no-such-service", `"serviceid":"`+projectID+`"`),
		event("b"),
		event("a", `"serviceid":"`+serviceID+`"`, `"causationid":"cause-1"`, `"traceparent":"`+traceparent+`"`,
			`"sequence":"7"`),
	))
	if len(h.store.batches) != 1 {
		t.Fatalf("%d writes, want 1", len(h.store.batches))
	}
	b := h.store.batches[0]
	if b.TokenHash != testTokenHash || b.Credential != credA1 || !b.ReceivedAt.Equal(receivedAt) ||
		!reflect.DeepEqual(b.Scope, testScope()) {
		t.Errorf("wrong context: %+v", b)
	}
	if len(b.Events) != 2 {
		t.Fatalf("%d events written, want the 2 valid ones", len(b.Events))
	}
	first := b.Events[0]
	if first.ContentHash == "" || first.ContentHash == b.Events[1].ContentHash {
		t.Errorf("content hashes %q and %q", first.ContentHash, b.Events[1].ContentHash)
	}
	var attributes map[string]any
	if err := json.Unmarshal(first.Attributes, &attributes); err != nil {
		t.Fatal(err)
	}
	// The stored attributes carry the credential's scope, which this event left out.
	for name, want := range map[string]string{"id": "a", "tenantid": credA1.TenantID, "projectid": projectID,
		"systemid": systemID, "environmentid": environmentID} {
		if attributes[name] != want {
			t.Errorf("stored attribute %s is %v, want %s", name, attributes[name], want)
		}
	}
	first.ContentHash, first.Attributes = "", nil
	want := database.EventRow{ServiceID: serviceID, EventID: "a", Source: "/checkout", Type: "order.created",
		EventTime: receivedAt, CorrelationID: "c-1", CausationID: "cause-1", Traceparent: traceparent, Sequence: "7",
		Data: []byte(`{"n":1}`)}
	if !reflect.DeepEqual(first, want) {
		t.Errorf("got  %+v\nwant %+v", first, want)
	}
	if e := b.Events[1]; e.EventID != "b" || e.ServiceID != "" {
		t.Errorf("the second event is %q of service %q, want b of none", e.EventID, e.ServiceID)
	}
}

func TestTheResponse(t *testing.T) {
	h := newHarness(t, nil)
	h.store.outcomes = map[string]database.StoredStatus{
		"stored": database.Duplicate, "conflict": database.Conflict, "unlinked": database.UnknownService,
	}
	service := `"serviceid":"` + serviceID + `"`
	response := h.mustSend(credA1, bodyOf(
		event("new"),
		event("new"),
		event("stored"),
		"5",
		event("stored"),
		event("conflict"),
		event("conflict"),
		event("unlinked", service),
		event("unlinked", service),
		`{"specversion":"1.0"}`,
		`{"specversion":"1.0","id":"no-source"}`,
		event("new", `"subject":"changed"`),
	))
	encoded, err := json.Marshal(response)
	if err != nil {
		t.Fatal(err)
	}
	var got any
	if err := json.Unmarshal(encoded, &got); err != nil {
		t.Fatal(err)
	}
	// The whole JSON is compared, so a member that should be absent, or present and "", is noticed.
	var want any
	if err := json.Unmarshal([]byte(`{
  "requestId": "`+testRequestID+`", "accepted": 1, "duplicates": 3, "rejected": 8,
  "items": [
    {"index": 0, "eventId": "new", "status": "accepted", "recordId": "`+recordID(1)+`"},
    {"index": 1, "eventId": "new", "status": "duplicate", "recordId": "`+recordID(1)+`"},
    {"index": 2, "eventId": "stored", "status": "duplicate", "recordId": "`+recordID(2)+`"},
    {"index": 3, "status": "rejected", "code": "INVALID_EVENT", "path": ""},
    {"index": 4, "eventId": "stored", "status": "duplicate", "recordId": "`+recordID(2)+`"},
    {"index": 5, "eventId": "conflict", "status": "rejected", "code": "EVENT_ID_CONFLICT", "path": "/id"},
    {"index": 6, "eventId": "conflict", "status": "rejected", "code": "EVENT_ID_CONFLICT", "path": "/id"},
    {"index": 7, "eventId": "unlinked", "status": "rejected", "code": "UNKNOWN_SERVICE", "path": "/serviceid"},
    {"index": 8, "eventId": "unlinked", "status": "rejected", "code": "UNKNOWN_SERVICE", "path": "/serviceid"},
    {"index": 9, "status": "rejected", "code": "MISSING_ATTRIBUTE", "path": "/id"},
    {"index": 10, "eventId": "no-source", "status": "rejected", "code": "MISSING_ATTRIBUTE", "path": "/source"},
    {"index": 11, "eventId": "new", "status": "rejected", "code": "EVENT_ID_CONFLICT", "path": "/id"}
  ]}`), &want); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(got, want) {
		t.Errorf("got %s", encoded)
	}

	text, err := os.ReadFile("../../../../packages/event-schema/schemas/ingest-response.v1.json")
	if err != nil {
		t.Fatal(err)
	}
	var schema map[string]any
	if err := json.Unmarshal(text, &schema); err != nil {
		t.Fatal(err)
	}
	if err := matches(schema, got); err != nil {
		t.Errorf("the response breaks its schema: %v", err)
	}
	// The checker itself must be able to fail.
	got.(map[string]any)["extra"] = true
	if matches(schema, got) == nil {
		t.Error("the schema check accepts an unknown member")
	}
}

// matches checks value against the few JSON Schema keywords the response schema uses. An unknown keyword
// is an error, so a change to the schema cannot go unchecked.
func matches(schema map[string]any, value any) error {
	object, isObject := value.(map[string]any)
	list, isList := value.([]any)
	number, isNumber := value.(float64)
	text, isText := value.(string)
	for keyword, rule := range schema {
		ok := true
		switch keyword {
		case "$schema", "$id", "title":
		case "type":
			ok = map[string]bool{"object": isObject, "array": isList, "string": isText,
				"integer": isNumber && number == float64(int64(number))}[rule.(string)]
		case "required":
			for _, name := range rule.([]any) {
				if _, found := object[name.(string)]; !found {
					return fmt.Errorf("%v is missing", name)
				}
			}
		case "additionalProperties":
			allowed, _ := schema["properties"].(map[string]any)
			for name := range object {
				if _, found := allowed[name]; !found && rule == false {
					return fmt.Errorf("%s is not allowed", name)
				}
			}
		case "properties":
			for name, member := range rule.(map[string]any) {
				if v, found := object[name]; found {
					if err := matches(member.(map[string]any), v); err != nil {
						return fmt.Errorf("%s: %w", name, err)
					}
				}
			}
		case "items":
			for i, item := range list {
				if err := matches(rule.(map[string]any), item); err != nil {
					return fmt.Errorf("item %d: %w", i, err)
				}
			}
		case "oneOf":
			var errs []error
			for _, option := range rule.([]any) {
				if err := matches(option.(map[string]any), value); err != nil {
					errs = append(errs, err)
				}
			}
			if len(rule.([]any))-len(errs) != 1 {
				return fmt.Errorf("not exactly one form matches: %w", errors.Join(errs...))
			}
		case "enum":
			ok = slices.Contains(rule.([]any), value)
		case "const":
			ok = rule == value
		case "minimum":
			ok = number >= rule.(float64)
		case "pattern":
			ok = regexp.MustCompile(rule.(string)).MatchString(text)
		default:
			return fmt.Errorf("the test does not know the keyword %q", keyword)
		}
		if !ok {
			return fmt.Errorf("%v breaks %s", value, keyword)
		}
	}
	return nil
}

func TestMetrics(t *testing.T) {
	h := newHarness(t, func(c *config.Config) { c.CredentialEventsPerMinute = 10 })
	h.store.outcomes = map[string]database.StoredStatus{"stored": database.Duplicate, "conflict": database.Conflict}
	h.mustSend(credA1, bodyOf(event("new"), event("new"), event("stored"), event("conflict"), "1", "2"))
	h.mustSend(credA1, events(4))
	for range 2 {
		wantLimited(t, h.sendUnread(credA1, 1000), "credential_events")
	}
	h.store.loadErr = database.ErrScopeInactive
	_, err := h.send(credB, events(1))
	wantError(t, err, gateway.CodeScopeInactive, "scope_inactive")
	h.store.loadErr = fmt.Errorf("down: %w", postgres.ErrUnavailable)
	if _, err := h.send(credB, events(1)); !errors.Is(err, postgres.ErrUnavailable) {
		t.Fatalf("got %v, want unavailable", err)
	}

	var collected metricdata.ResourceMetrics
	if err := h.reader.Collect(context.Background(), &collected); err != nil {
		t.Fatal(err)
	}
	// Every series and its value, or for the histogram its count. Listing them all also shows that no
	// attribute holds an organization, credential, event ID or path.
	got := map[string]int64{}
	for _, scope := range collected.ScopeMetrics {
		for _, m := range scope.Metrics {
			switch data := m.Data.(type) {
			case metricdata.Sum[int64]:
				for _, p := range data.DataPoints {
					got[m.Name+" "+p.Attributes.Encoded(attribute.DefaultEncoder())] = p.Value
				}
			case metricdata.Histogram[int64]:
				for _, p := range data.DataPoints {
					got[m.Name+" "+p.Attributes.Encoded(attribute.DefaultEncoder())] = int64(p.Count)
				}
			default:
				t.Fatalf("%s has unexpected data %T", m.Name, m.Data)
			}
		}
	}
	want := map[string]int64{
		"continuity_ingest_events_total code=,status=accepted":                  5,
		"continuity_ingest_events_total code=,status=duplicate":                 2,
		"continuity_ingest_events_total code=EVENT_ID_CONFLICT,status=rejected": 1,
		"continuity_ingest_events_total code=INVALID_EVENT,status=rejected":     2,
		"continuity_ingest_event_bytes ":                                        10,
	}
	if !maps.Equal(got, want) {
		t.Errorf("got  %v\nwant %v", got, want)
	}
}
