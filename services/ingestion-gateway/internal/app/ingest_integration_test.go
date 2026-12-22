//go:build integration

package app

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"reflect"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/AmarnathCKR/continuity-os/services/ingestion-gateway/internal/credential"
	"github.com/AmarnathCKR/continuity-os/services/ingestion-gateway/internal/gateway"
	"github.com/AmarnathCKR/continuity-os/services/internal/platform/testdb"
	"github.com/jackc/pgx/v5"
)

// startPipeline runs the gateway with its real pipeline.
func startPipeline(t *testing.T, db testdb.DB, overrides ...string) (string, *lockedBuffer) {
	t.Helper()
	address, logs, _ := startWithOptions(t, gatewaySettings(db.IngestURL, overrides...), Options{})
	return address, logs
}

// batchBody is a request body, padded with trailing spaces, which JSON allows, to size bytes if that is
// longer. It lets a test use an exact number of bytes.
func batchBody(size int, events ...string) string {
	body := `{"events":[` + strings.Join(events, ",") + `]}`
	return body + strings.Repeat(" ", max(0, size-len(body)))
}

// sendBody sends a body exactly as given.
func sendBody(t *testing.T, address, token, body, requestID string) (*http.Response, string) {
	t.Helper()
	r, err := http.NewRequest(http.MethodPost, "http://"+address+gateway.IngestPath, strings.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	r.Header.Set("Content-Type", "application/json")
	r.Header.Set("Authorization", "Bearer "+token)
	if requestID != "" {
		r.Header.Set("X-Request-ID", requestID)
	}
	response, err := http.DefaultClient.Do(r)
	if err != nil {
		t.Fatal(err)
	}
	defer response.Body.Close()
	raw, err := io.ReadAll(response.Body)
	if err != nil {
		t.Fatal(err)
	}
	return response, string(raw)
}

// sendPartly declares length body bytes over a raw connection, sends only sent, and returns everything
// the gateway answers until it closes the connection. It fails if that takes longer than limit.
func sendPartly(t *testing.T, p producer, length int, sent string, limit time.Duration) string {
	t.Helper()
	conn, err := net.Dial("tcp", p.address)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	if err := conn.SetDeadline(time.Now().Add(limit)); err != nil {
		t.Fatal(err)
	}
	_, err = fmt.Fprintf(conn, "POST %s HTTP/1.1\r\nHost: %s\r\nContent-Type: application/json\r\n"+
		"Authorization: Bearer %s\r\nContent-Length: %d\r\n\r\n%s", gateway.IngestPath, p.address, p.token, length, sent)
	if err != nil {
		t.Fatal(err)
	}
	// ReadAll returns without an error only at the end of the connection.
	answer, err := io.ReadAll(conn)
	if err != nil {
		t.Fatalf("the connection did not end cleanly within %v: %v (received %q)", limit, err, answer)
	}
	return string(answer)
}

// wantItem checks one item. An empty code means the event must not be rejected.
func wantItem(t *testing.T, r reply, index int, status, code, path string) {
	t.Helper()
	if r.Status != http.StatusOK || index >= len(r.Body.Items) {
		t.Fatalf("status %d with %d items: %s", r.Status, len(r.Body.Items), r.Raw)
	}
	item := r.Body.Items[index]
	gotPath := ""
	if item.Path != nil {
		gotPath = *item.Path
	}
	if item.Index != index || item.Status != status || item.Code != code || gotPath != path {
		t.Errorf("item %d: got %d %s %s %q, want %s %s %q", index, item.Index, item.Status, item.Code, gotPath,
			status, code, path)
	}
	if (item.RecordID != "") != (status != "rejected") {
		t.Errorf("item %d: status %s with recordId %q", index, item.Status, item.RecordID)
	}
}

// wantRows checks how many events are stored, each with exactly one queue row.
func wantRows(t *testing.T, p producer, want int) {
	t.Helper()
	if stored, queued := p.rows(t); stored != want || queued != want {
		t.Errorf("%d events stored and %d queued, want %d of each", stored, queued, want)
	}
}

func wantFailure(t *testing.T, r reply, status int, code gateway.Code) {
	t.Helper()
	if r.Status != status || r.Code != string(code) {
		t.Errorf("got %d %s, want %d %s: %s", r.Status, r.Code, status, code, r.Raw)
	}
}

// inboxRow is the event_inbox row of one record.
type inboxRow struct {
	TenantID, ProjectID, SystemID, EnvironmentID, CredentialID string
	ServiceID, Sequence, CausationID, Traceparent, TraceID     *string
	EventID, Source, Type, CorrelationID                       string
	EventTime, ReceivedAt                                      time.Time
	ClockSkew                                                  bool
	Envelope                                                   map[string]any
	Data                                                       string
}

func readInbox(t *testing.T, db testdb.DB, recordID string) inboxRow {
	t.Helper()
	var r inboxRow
	var envelope string
	db.QueryRow(t, `SELECT tenant_id::text, project_id::text, system_id::text, environment_id::text,
  credential_id::text, service_id::text, sequence, causation_id, traceparent, trace_id, event_id, source, type,
  correlation_id, event_time, received_at, clock_skew, envelope::text, data::text
FROM continuityos.event_inbox WHERE id = $1`,
		[]any{&r.TenantID, &r.ProjectID, &r.SystemID, &r.EnvironmentID, &r.CredentialID, &r.ServiceID,
			&r.Sequence, &r.CausationID, &r.Traceparent, &r.TraceID, &r.EventID, &r.Source, &r.Type,
			&r.CorrelationID, &r.EventTime, &r.ReceivedAt, &r.ClockSkew, &envelope, &r.Data}, recordID)
	if err := json.Unmarshal([]byte(envelope), &r.Envelope); err != nil {
		t.Fatal(err)
	}
	return r
}

func TestAMixedBatchIsStoredAndAnsweredEventByEvent(t *testing.T) {
	db := testdb.Get(t)
	address, _ := startPipeline(t, db)
	p := newProducer(t, db, address, testdb.CredentialOptions{})

	const traceID = "4bf92f3577b34da6a3ce929d0e0e4736"
	const traceparent = "00-" + traceID + "-00f067aa0ba902b7-01"
	// Two hours old, so beyond the allowed clock skew. The producer's own text for it is kept.
	oldTime := time.Now().UTC().Add(-2 * time.Hour).Truncate(time.Second)
	oldText := oldTime.Format("2006-01-02T15:04:05") + "+00:00"
	full := `{"specversion":"1.0","id":"full","source":"/billing","type":"invoice.paid","time":"` + oldText +
		`","correlationid":"c-9","causationid":"cause-1","traceparent":"` + traceparent +
		`","sequence":7,"region":"eu","data":{"amount":10.50,"note":"first"}}`
	minimal := event("minimal", `{"n":1}`)

	before := time.Now().Truncate(time.Microsecond)
	r := p.send(t,
		full,
		minimal,
		full,
		event("ambiguous", `{}`, `"payload":{}`),
		event("minimal", `{"n":2}`),
		event("with-service", `{}`, `"serviceid":"`+p.scope.ServiceID+`"`),
	)
	after := time.Now()

	wantItem(t, r, 0, "accepted", "", "")
	wantItem(t, r, 1, "accepted", "", "")
	wantItem(t, r, 2, "duplicate", "", "")
	wantItem(t, r, 3, "rejected", "AMBIGUOUS_DATA", "/data")
	wantItem(t, r, 4, "rejected", "EVENT_ID_CONFLICT", "/id")
	wantItem(t, r, 5, "accepted", "", "")
	if r.Body.Accepted != 3 || r.Body.Duplicates != 1 || r.Body.Rejected != 2 || len(r.Body.Items) != 6 {
		t.Errorf("wrong counts: %s", r.Raw)
	}
	if r.Body.RequestID == "" || r.Body.RequestID != r.Header.Get("X-Request-ID") {
		t.Errorf("requestId %q, header %q", r.Body.RequestID, r.Header.Get("X-Request-ID"))
	}
	for i, want := range []string{"full", "minimal", "full", "ambiguous", "minimal", "with-service"} {
		if got := r.Body.Items[i].EventID; got == nil || *got != want {
			t.Errorf("item %d: eventId %v, want %s", i, got, want)
		}
	}
	if r.Body.Items[2].RecordID != r.Body.Items[0].RecordID {
		t.Error("the repeat has another recordId than its first")
	}

	// A credential with a service gives it to an event that names none.
	forService := newProducer(t, db, address, testdb.CredentialOptions{ForService: true})
	s := forService.send(t, event("inherits", `{}`))
	wantItem(t, s, 0, "accepted", "", "")
	if t.Failed() {
		t.FailNow()
	}

	text := func(v string) *string { return &v }
	scoped := func(p producer, envelope map[string]any) map[string]any {
		envelope["specversion"] = "1.0"
		envelope["tenantid"], envelope["projectid"] = p.scope.TenantID, p.scope.ProjectID
		envelope["systemid"], envelope["environmentid"] = p.scope.SystemID, p.scope.EnvironmentID
		return envelope
	}

	row := readInbox(t, db, r.Body.Items[0].RecordID)
	if row.ReceivedAt.Before(before) || row.ReceivedAt.After(after) {
		t.Errorf("received_at %v is not between %v and %v", row.ReceivedAt, before, after)
	}
	if !row.EventTime.Equal(oldTime) {
		t.Errorf("event_time %v, want %v", row.EventTime, oldTime)
	}
	row.ReceivedAt, row.EventTime = time.Time{}, time.Time{}
	want := inboxRow{
		TenantID: p.scope.TenantID, ProjectID: p.scope.ProjectID, SystemID: p.scope.SystemID,
		EnvironmentID: p.scope.EnvironmentID, CredentialID: p.credentialID,
		Sequence: text("0000000007"), CausationID: text("cause-1"), Traceparent: text(traceparent),
		TraceID: text(traceID), EventID: "full", Source: "/billing", Type: "invoice.paid", CorrelationID: "c-9",
		ClockSkew: true,
		Envelope: scoped(p, map[string]any{
			"id": "full", "source": "/billing", "type": "invoice.paid", "time": oldText, "correlationid": "c-9",
			"causationid": "cause-1", "traceparent": traceparent, "sequence": "0000000007", "region": "eu",
		}),
		// The number keeps its trailing zero.
		Data: `{"note": "first", "amount": 10.50}`,
	}
	if !reflect.DeepEqual(row, want) {
		t.Errorf("full event stored as\n%+v\nwant\n%+v", row, want)
	}

	row = readInbox(t, db, r.Body.Items[1].RecordID)
	if row.ServiceID != nil || row.Sequence != nil || row.CausationID != nil || row.Traceparent != nil ||
		row.TraceID != nil {
		t.Errorf("absent attributes are not NULL: %+v", row)
	}
	if row.ClockSkew {
		t.Error("a current event is flagged for clock skew")
	}
	if row.Data != `{"n": 1}` {
		t.Errorf("data %s: the conflicting repeat must not replace the first", row.Data)
	}
	for _, name := range []string{"data", "payload", "serviceid", "sequence"} {
		if _, present := row.Envelope[name]; present {
			t.Errorf("the envelope has %s", name)
		}
	}

	for name, c := range map[string]struct {
		p        producer
		recordID string
	}{
		"named by the event":        {p, r.Body.Items[5].RecordID},
		"taken from its credential": {forService, s.Body.Items[0].RecordID},
	} {
		row := readInbox(t, db, c.recordID)
		if row.ServiceID == nil || *row.ServiceID != c.p.scope.ServiceID ||
			row.Envelope["serviceid"] != c.p.scope.ServiceID {
			t.Errorf("service %s: stored %v, envelope %v", name, row.ServiceID, row.Envelope["serviceid"])
		}
	}

	wantRows(t, p, 3)
	wantRows(t, forService, 1)
	var queued, fresh int
	db.QueryRow(t, `SELECT count(*), count(*) FILTER (WHERE publish_attempts = 0 AND parked_at IS NULL)
FROM continuityos.event_outbox WHERE tenant_id = $1`, []any{&queued, &fresh}, p.scope.TenantID)
	if queued != 3 || fresh != 3 {
		t.Errorf("%d queue rows, %d of them new; want 3", queued, fresh)
	}
}

func TestARetryIsADuplicateAndChangedContentAConflict(t *testing.T) {
	db := testdb.Get(t)
	address, _ := startPipeline(t, db)
	p := newProducer(t, db, address, testdb.CredentialOptions{})

	original := event("order-1", `{"total":5}`)
	first := p.send(t, original)
	wantItem(t, first, 0, "accepted", "", "")
	recordID := first.Body.Items[0].RecordID
	snapshot := func() string {
		var row string
		db.QueryRow(t, `SELECT to_jsonb(i)::text FROM continuityos.event_inbox AS i WHERE id = $1`,
			[]any{&row}, recordID)
		return row
	}
	stored := snapshot()

	for name, retry := range map[string]string{
		"the same":             original,
		"payload for data":     strings.Replace(original, `"data":`, `"payload":`, 1),
		"own scope attributes": strings.TrimSuffix(original, "}") + `,"tenantid":"` + p.scope.TenantID + `"}`,
	} {
		r := p.send(t, retry)
		wantItem(t, r, 0, "duplicate", "", "")
		if got := r.Body.Items[0].RecordID; got != recordID {
			t.Errorf("%s: recordId %s, want %s", name, got, recordID)
		}
	}
	for name, changed := range map[string]string{
		"data":            strings.Replace(original, `"total":5`, `"total":6`, 1),
		"number spelling": strings.Replace(original, `"total":5`, `"total":5.0`, 1),
		"an attribute":    strings.Replace(original, `"c-1"`, `"c-2"`, 1),
	} {
		t.Log("changed:", name)
		wantItem(t, p.send(t, changed), 0, "rejected", "EVENT_ID_CONFLICT", "/id")
	}
	if now := snapshot(); now != stored {
		t.Errorf("the stored row changed from\n%s\nto\n%s", stored, now)
	}
	wantRows(t, p, 1)

	// The source and the service are part of the identity.
	r := p.send(t,
		strings.Replace(original, `"/checkout"`, `"/refunds"`, 1),
		strings.TrimSuffix(original, "}")+`,"serviceid":"`+p.scope.ServiceID+`"}`)
	wantItem(t, r, 0, "accepted", "", "")
	wantItem(t, r, 1, "accepted", "", "")
	wantRows(t, p, 3)
}

// PostgreSQL's jsonb cannot hold these values, so letting one through would fail the whole batch.
func TestAnEventPostgreSQLCannotStoreRejectsOnlyItself(t *testing.T) {
	db := testdb.Get(t)
	address, _ := startPipeline(t, db)
	p := newProducer(t, db, address, testdb.CredentialOptions{})

	r := p.send(t,
		event("good-1", `{"x":1}`),
		event("nul", `{"x":"\u0000"}`),
		event("good-2", `{"x":"\ud83d\ude00"}`),
		event("surrogate", `{"x":"\ud800"}`),
		event("tiny", `{"x":1e-100000}`),
		event("good-3", `{"x":1e-5}`),
	)
	for i, rejected := range []bool{false, true, false, true, true, false} {
		if rejected {
			wantItem(t, r, i, "rejected", "INVALID_JSON", "/data/x")
		} else {
			wantItem(t, r, i, "accepted", "", "")
		}
	}
	wantRows(t, p, 3)
}

// Settings for tests that send much at once: only the behavior under test may refuse a request.
var roomy = []string{
	"INGEST_REQUESTS_PER_ADDRESS_PER_MINUTE", "100000", "INGEST_RATE_LIMIT_PER_MINUTE", "100000",
	"TENANT_INGEST_RATE_PER_MINUTE", "100000", "INGEST_MAX_CONCURRENT_REQUESTS", "256",
	"INGEST_DB_POOL_MAX", "10", "INGEST_REQUEST_TIMEOUT_MS", "20000",
}

// sendTogether sends every batch at the same moment and returns the replies in order.
func sendTogether(t *testing.T, p producer, batches [][]string) []reply {
	t.Helper()
	replies, errs := make([]reply, len(batches)), make([]error, len(batches))
	begin := make(chan struct{})
	var wg sync.WaitGroup
	for i, batch := range batches {
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-begin
			replies[i], errs[i] = p.try(batch...)
		}()
	}
	close(begin)
	wg.Wait()
	for i, err := range errs {
		if err != nil {
			t.Fatalf("request %d: %v", i, err)
		}
	}
	return replies
}

// wantOneRecordEach checks that every identity was accepted exactly once over all replies and was a
// duplicate of that same record everywhere else.
func wantOneRecordEach(t *testing.T, replies []reply, identities int) {
	t.Helper()
	accepted, records := map[string]int{}, map[string]string{}
	for i, r := range replies {
		if r.Status != http.StatusOK {
			t.Fatalf("request %d: %d %s", i, r.Status, r.Raw)
		}
		for _, item := range r.Body.Items {
			if item.EventID == nil || item.RecordID == "" || item.Status != "accepted" && item.Status != "duplicate" {
				t.Fatalf("request %d: unexpected item in %s", i, r.Raw)
			}
			id := *item.EventID
			if item.Status == "accepted" {
				accepted[id]++
			}
			if known, found := records[id]; found && known != item.RecordID {
				t.Errorf("%s has records %s and %s", id, known, item.RecordID)
			}
			records[id] = item.RecordID
		}
	}
	if len(records) != identities {
		t.Errorf("%d identities answered, want %d", len(records), identities)
	}
	for id := range records {
		if accepted[id] != 1 {
			t.Errorf("%s was accepted %d times", id, accepted[id])
		}
	}
}

func TestParallelSendsOfOneIdentityStoreItOnce(t *testing.T) {
	db := testdb.Get(t)
	address, _ := startPipeline(t, db, roomy...)
	p := newProducer(t, db, address, testdb.CredentialOptions{})

	e := event("same", `{"n":1}`)
	batches := make([][]string, 50)
	for i := range batches {
		batches[i] = []string{e}
	}
	wantOneRecordEach(t, sendTogether(t, p, batches), 1)
	wantRows(t, p, 1)
}

// Batches that insert the same rows in opposite orders would deadlock if the gateway kept their order.
func TestParallelBatchesInOppositeOrdersDoNotDeadlock(t *testing.T) {
	db := testdb.Get(t)
	address, logs := startPipeline(t, db, roomy...)
	p := newProducer(t, db, address, testdb.CredentialOptions{})

	const rounds, size = 5, 50
	for round := range rounds {
		forward := make([]string, size)
		for i := range forward {
			forward[i] = event(fmt.Sprintf("r%d-%02d", round, i), `{}`)
		}
		backward := slices.Clone(forward)
		slices.Reverse(backward)
		var batches [][]string
		for range 8 {
			batches = append(batches, forward, backward)
		}
		wantOneRecordEach(t, sendTogether(t, p, batches), size)
	}
	wantRows(t, p, rounds*size)
	if strings.Contains(logs.String(), "40P01") {
		t.Error("PostgreSQL reported a deadlock")
	}
}

func TestAnInactiveScopeStoresNothing(t *testing.T) {
	db := testdb.Get(t)
	address, _ := startPipeline(t, db)
	for table, id := range map[string]func(testdb.Scope) string{
		"environments": func(s testdb.Scope) string { return s.EnvironmentID },
		"systems":      func(s testdb.Scope) string { return s.SystemID },
		"projects":     func(s testdb.Scope) string { return s.ProjectID },
	} {
		t.Run(table, func(t *testing.T) {
			p := newProducer(t, db, address, testdb.CredentialOptions{})
			// Accepted first, so the refusal is due to the archive, and a remembered token does not
			// outlive it.
			wantItem(t, p.send(t, event("before", `{}`)), 0, "accepted", "", "")
			db.Exec(t, "UPDATE continuityos."+table+" SET status = 'archived' WHERE id = $1", id(p.scope))
			wantFailure(t, p.send(t, event("after", `{}`)), http.StatusForbidden, gateway.CodeScopeInactive)
			wantRows(t, p, 1)
		})
	}
}

func TestAnUnlinkedServiceRejectsOnlyItsEvent(t *testing.T) {
	db := testdb.Get(t)
	address, _ := startPipeline(t, db)
	p := newProducer(t, db, address, testdb.CredentialOptions{})
	other := db.CreateScope(t)
	var unlinked string
	db.QueryRow(t, `INSERT INTO continuityos.services (tenant_id, system_id, name) VALUES ($1, $2, 'unlinked')
RETURNING id::text`, []any{&unlinked}, p.scope.TenantID, p.scope.SystemID)

	service := func(id string) string { return `"serviceid":"` + id + `"` }
	r := p.send(t,
		event("none", `{}`),
		event("unlinked", `{}`, service(unlinked)),
		event("another-organization", `{}`, service(other.ServiceID)),
		event("linked", `{}`, service(p.scope.ServiceID)),
	)
	wantItem(t, r, 0, "accepted", "", "")
	wantItem(t, r, 1, "rejected", "UNKNOWN_SERVICE", "/serviceid")
	wantItem(t, r, 2, "rejected", "UNKNOWN_SERVICE", "/serviceid")
	wantItem(t, r, 3, "accepted", "", "")
	wantRows(t, p, 2)
}

func TestEventsLandOnlyInTheCredentialsOrganization(t *testing.T) {
	db := testdb.Get(t)
	address, _ := startPipeline(t, db)
	p := newProducer(t, db, address, testdb.CredentialOptions{})
	other := newProducer(t, db, address, testdb.CredentialOptions{})

	attribute := func(name, value string) string { return `"` + name + `":"` + value + `"` }
	r := p.send(t,
		event("tenant", `{}`, attribute("tenantid", other.scope.TenantID)),
		event("project", `{}`, attribute("projectid", other.scope.ProjectID)),
		event("system", `{}`, attribute("systemid", other.scope.SystemID)),
		event("environment", `{}`, attribute("environmentid", other.scope.EnvironmentID)),
		event("own", `{}`, attribute("tenantid", p.scope.TenantID), attribute("projectid", p.scope.ProjectID),
			attribute("systemid", p.scope.SystemID), attribute("environmentid", p.scope.EnvironmentID)),
	)
	wantItem(t, r, 0, "rejected", "SCOPE_MISMATCH", "/tenantid")
	wantItem(t, r, 1, "rejected", "SCOPE_MISMATCH", "/projectid")
	wantItem(t, r, 2, "rejected", "SCOPE_MISMATCH", "/systemid")
	wantItem(t, r, 3, "rejected", "SCOPE_MISMATCH", "/environmentid")
	wantItem(t, r, 4, "accepted", "", "")

	inOrganization := func(tenantID string) (stored, queued int) {
		db.QueryRow(t, `SELECT (SELECT count(*) FROM continuityos.event_inbox WHERE tenant_id = $1),
  (SELECT count(*) FROM continuityos.event_outbox WHERE tenant_id = $1)`, []any{&stored, &queued}, tenantID)
		return stored, queued
	}
	if stored, queued := inOrganization(p.scope.TenantID); stored != 1 || queued != 1 {
		t.Errorf("own organization: %d stored, %d queued, want 1 of each", stored, queued)
	}
	if stored, queued := inOrganization(other.scope.TenantID); stored != 0 || queued != 0 {
		t.Errorf("the other organization got %d events and %d queue rows", stored, queued)
	}

	// The same id in another organization is another event, not a duplicate that would reveal the first.
	wantItem(t, other.send(t, event("own", `{}`)), 0, "accepted", "", "")
	if stored, queued := inOrganization(other.scope.TenantID); stored != 1 || queued != 1 {
		t.Errorf("the other organization: %d stored, %d queued, want 1 of each", stored, queued)
	}
	wantRows(t, p, 1)
}

func TestWholeRequestFailuresUseTheErrorEnvelope(t *testing.T) {
	db := testdb.Get(t)
	address, _ := startPipeline(t, db, "INGEST_MAX_BATCH_EVENTS", "3")
	p := newProducer(t, db, address, testdb.CredentialOptions{})

	good := event("a", `{}`)
	for name, body := range map[string]string{
		"no events":       `{"events":[]}`,
		"invalid JSON":    `{"events":[` + good + `}`,
		"invalid UTF-8":   batchBody(0, event("a", "{\"x\":\"\xff\"}")),
		"another member":  `{"events":[` + good + `],"extra":1}`,
		"too many events": batchBody(0, good, event("b", `{}`), event("c", `{}`), event("d", `{}`)),
	} {
		t.Run(name, func(t *testing.T) {
			const requestID = "0b9f8a56-6a0c-4a52-9a55-0f3f5f6a7b11"
			response, raw := sendBody(t, address, p.token, body, requestID)
			var got struct {
				Error struct {
					Code      string `json:"code"`
					Message   string `json:"message"`
					RequestID string `json:"requestId"`
				} `json:"error"`
			}
			decoder := json.NewDecoder(strings.NewReader(raw))
			decoder.DisallowUnknownFields()
			if err := decoder.Decode(&got); err != nil {
				t.Fatalf("%v: %s", err, raw)
			}
			if response.StatusCode != 400 || got.Error.Code != "INVALID_REQUEST" || got.Error.Message == "" ||
				got.Error.RequestID != requestID || response.Header.Get("X-Request-ID") != requestID {
				t.Errorf("got %d %s", response.StatusCode, raw)
			}
		})
	}
	wantRows(t, p, 0)
	// The most events allowed is allowed.
	r := p.send(t, good, event("b", `{}`), event("c", `{}`))
	wantItem(t, r, 2, "accepted", "", "")
}

func TestOverTheEventLimitIsRefusedWhole(t *testing.T) {
	db := testdb.Get(t)
	address, _ := startPipeline(t, db, "INGEST_MAX_BATCH_EVENTS", "5", "INGEST_RATE_LIMIT_PER_MINUTE", "5")
	p := newProducer(t, db, address, testdb.CredentialOptions{})

	wantItem(t, p.send(t, event("a", `{}`), event("b", `{}`), event("c", `{}`)), 2, "accepted", "", "")
	// Two are left, and one more comes only every 12 seconds.
	r := p.send(t, event("d", `{}`), event("e", `{}`), event("f", `{}`), event("g", `{}`))
	wantFailure(t, r, http.StatusTooManyRequests, gateway.CodeRateLimited)
	seconds, err := strconv.Atoi(r.Header.Get("Retry-After"))
	if err != nil || seconds < 1 || seconds > 60 {
		t.Errorf("Retry-After %q", r.Header.Get("Retry-After"))
	}
	wantRows(t, p, 3)
	// The refused request used nothing, so what was left still is.
	wantItem(t, p.send(t, event("d", `{}`), event("e", `{}`)), 1, "accepted", "", "")
	wantRows(t, p, 5)
}

// Every limit holds exactly one full batch, so any charge for an unknown token would refuse the producer.
func TestUnknownTokensUseNoneOfACredentialsLimits(t *testing.T) {
	db := testdb.Get(t)
	const size = 4096
	address, _ := startPipeline(t, db,
		"INGEST_MAX_EVENT_BYTES", "4096", "INGEST_MAX_BATCH_BYTES", "4096", "INGEST_BYTES_PER_MINUTE", "4096",
		"TENANT_INGEST_BYTES_PER_MINUTE", "4096", "INGEST_GLOBAL_BYTES_PER_MINUTE", "4096",
		"INGEST_MAX_BATCH_EVENTS", "5", "INGEST_RATE_LIMIT_PER_MINUTE", "5", "TENANT_INGEST_RATE_PER_MINUTE", "5")
	p := newProducer(t, db, address, testdb.CredentialOptions{})
	events := make([]string, 5)
	for i := range events {
		events[i] = event(fmt.Sprintf("e%d", i), `{}`)
	}
	body := batchBody(size, events...)
	if len(body) != size {
		t.Fatalf("the body is %d bytes, not %d", len(body), size)
	}

	for i := range 50 {
		if response, raw := sendBody(t, address, newToken(), body, ""); response.StatusCode != 401 {
			t.Fatalf("unknown token %d: %d %s", i, response.StatusCode, raw)
		}
	}
	if response, raw := sendBody(t, address, p.token, body, ""); response.StatusCode != 200 {
		t.Fatalf("the credential's full batch: %d %s", response.StatusCode, raw)
	}
	wantRows(t, p, 5)
	// The limits are as small as this test assumes.
	if response, raw := sendBody(t, address, p.token, body, ""); response.StatusCode != 429 {
		t.Fatalf("a second full batch: %d %s", response.StatusCode, raw)
	}
}

func TestARefusalBeforeTheBodyClosesTheConnection(t *testing.T) {
	db := testdb.Get(t)
	const size = 1 << 20
	// The request timeout is far longer than the test waits, so an answer cannot be due to it.
	address, _ := startPipeline(t, db, "INGEST_BYTES_PER_MINUTE", strconv.Itoa(size),
		"INGEST_REQUEST_TIMEOUT_MS", "60000")
	p := newProducer(t, db, address, testdb.CredentialOptions{})
	if response, raw := sendBody(t, address, p.token, batchBody(size, event("a", `{}`)), ""); response.StatusCode != 200 {
		t.Fatalf("using up the byte limit: %d %s", response.StatusCode, raw)
	}

	answer := sendPartly(t, p, size, "", 15*time.Second)
	head, body, _ := strings.Cut(answer, "\r\n\r\n")
	if !strings.HasPrefix(head, "HTTP/1.1 429 ") || !strings.Contains(head, "\r\nConnection: close") ||
		!strings.Contains(head, "\r\nRetry-After: ") || !strings.Contains(body, `"RATE_LIMITED"`) {
		t.Errorf("got %q", answer)
	}
	wantRows(t, p, 1)
}

func TestAStalledBodyEndsWithinTheRequestTimeout(t *testing.T) {
	db := testdb.Get(t)
	// One request at a time, so the request after the stalled one shows that its slot was freed.
	address, _ := startPipeline(t, db, "INGEST_REQUEST_TIMEOUT_MS", "1000", "INGEST_MAX_CONCURRENT_REQUESTS", "1")
	p := newProducer(t, db, address, testdb.CredentialOptions{})

	// All but one declared byte arrives, and it is a complete batch, so storing what came would show.
	body := batchBody(0, event("stalled", `{}`))
	started := time.Now()
	answer := sendPartly(t, p, len(body)+1, body, 10*time.Second)
	// The timeout, with room for a slow machine but less than the 5 s default or the 6 s read timeout.
	if elapsed := time.Since(started); elapsed > 4*time.Second {
		t.Errorf("ended after %v", elapsed)
	}
	if answer != "" && !strings.HasPrefix(answer, "HTTP/1.1 503 ") {
		t.Errorf("got %q", answer)
	}
	wantRows(t, p, 0)
	wantItem(t, p.send(t, event("next", `{}`)), 0, "accepted", "", "")
	wantRows(t, p, 1)
}

// holdIdentity inserts an event with p's scope, without a service, as the superuser and leaves it
// uncommitted, so the gateway's insert of the same identity waits. The returned function rolls it back.
func holdIdentity(t *testing.T, p producer, eventID string) (release func()) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	conn, err := pgx.Connect(ctx, p.db.AdminURL)
	if err != nil {
		cancel()
		t.Fatal(err)
	}
	var once sync.Once
	release = func() {
		once.Do(func() {
			// Closing the connection would roll back too, but only some time later.
			_, _ = conn.Exec(ctx, "ROLLBACK")
			_ = conn.Close(ctx)
			cancel()
		})
	}
	t.Cleanup(release)
	if _, err := conn.Exec(ctx, "BEGIN"); err != nil {
		t.Fatal(err)
	}
	if _, err := conn.Exec(ctx, `INSERT INTO continuityos.event_inbox (tenant_id, project_id, system_id,
  environment_id, credential_id, event_id, source, type, event_time, received_at, clock_skew, correlation_id,
  content_hash, envelope, data)
VALUES ($1, $2, $3, $4, $5, $6, '/checkout', 'order.created', now(), now(), false, 'c-1', repeat('0', 64), '{}', '{}')`,
		p.scope.TenantID, p.scope.ProjectID, p.scope.SystemID, p.scope.EnvironmentID, p.credentialID,
		eventID); err != nil {
		t.Fatal(err)
	}
	return release
}

func TestADatabaseFailureDuringTheWriteStoresNothing(t *testing.T) {
	db := testdb.Get(t)
	address, logs := startPipeline(t, db, "INGEST_REQUEST_TIMEOUT_MS", "1500")
	p := newProducer(t, db, address, testdb.CredentialOptions{})
	release := holdIdentity(t, p, "held")

	// Events are inserted in order of identity, so "free" is inserted before the wait for "held".
	batch := []string{event("free", `{}`), event("held", `{}`)}
	wantFailure(t, p.send(t, batch...), http.StatusServiceUnavailable, gateway.CodeUnavailable)
	if !strings.Contains(logs.String(), `"cause_code":"database"`) {
		t.Error("the 503 was not due to the database")
	}
	// The time ran out in PostgreSQL or in the gateway, whichever noticed first.
	if log := logs.String(); !strings.Contains(log, `"db_error":"timed out"`) &&
		!strings.Contains(log, `"db_error":"SQLSTATE 57014"`) && !strings.Contains(log, `"db_error":"SQLSTATE 55P03"`) {
		t.Error("the log does not say that the write timed out")
	}
	release()
	wantRows(t, p, 0)

	// The answer said to retry, and a retry stores both.
	r := p.send(t, batch...)
	wantItem(t, r, 0, "accepted", "", "")
	wantItem(t, r, 1, "accepted", "", "")
	wantRows(t, p, 2)
}

func TestTheLogsHoldNoTokenOrEventContent(t *testing.T) {
	db := testdb.Get(t)
	address, logs, stop := startWithOptions(t, gatewaySettings(db.IngestURL, "LOG_LEVEL", "trace",
		"INGEST_REQUEST_TIMEOUT_MS", "1500", "INGEST_MAX_BATCH_EVENTS", "5", "INGEST_RATE_LIMIT_PER_MINUTE", "13"),
		Options{})
	p := newProducer(t, db, address, testdb.CredentialOptions{})
	unknown := p
	unknown.token = newToken()

	// Random, so that finding one in the log can only mean it was logged.
	id, held, secret := "id-"+testdb.Random(12), "held-"+testdb.Random(12), "secret-"+testdb.Random(12)
	data := `{"` + secret + `":"` + secret + `"}`
	original := event(id, data)
	statuses := map[int]int{}
	send := func(p producer, events ...string) {
		t.Helper()
		statuses[p.send(t, events...).Status]++
	}
	// Every outcome: accepted, duplicate, conflict, rejected, a malformed body, an unknown token, a
	// database failure, an inactive scope, and the event limit.
	send(p, original)                                                                     // 1 event
	send(p, original, strings.Replace(original, `"c-1"`, `"c-2"`, 1))                     // 3
	send(p, event(id, `{"`+secret+`":"\u0000"}`), event(id+"x", data, `"payload":`+data)) // 5
	send(p, `{"`+secret+`":`+`"`+id+`"`)
	send(unknown, original)
	release := holdIdentity(t, p, held)
	send(p, event(held, data)) // 6
	release()
	db.Exec(t, "UPDATE continuityos.environments SET status = 'archived' WHERE id = $1", p.scope.EnvironmentID)
	send(p, original) // Refused before its events are counted.
	db.Exec(t, "UPDATE continuityos.environments SET status = 'active' WHERE id = $1", p.scope.EnvironmentID)
	send(p, original, original, original, original, original) // 11
	send(p, original, original, original, original, original) // Over 13.
	want := map[int]int{200: 4, 400: 1, 401: 1, 403: 1, 429: 1, 503: 1}
	if !reflect.DeepEqual(statuses, want) {
		t.Errorf("statuses %v, want %v", statuses, want)
	}

	// Stopped first, so every line has been written.
	if err := stop(); err != nil {
		t.Fatal(err)
	}
	text := logs.String()
	if got := strings.Count(text, `"msg":"request completed"`); got != 9 {
		t.Errorf("%d requests logged, want 9", got)
	}
	for name, value := range map[string]string{
		"the token":             strings.TrimPrefix(p.token, credential.Prefix),
		"the token's hash":      credential.Hash(p.token),
		"an unknown token":      strings.TrimPrefix(unknown.token, credential.Prefix),
		"an unknown token hash": credential.Hash(unknown.token),
		"an event id":           id,
		"the held event's id":   held,
		"event data":            secret,
	} {
		if strings.Contains(text, value) {
			t.Errorf("%s was logged", name)
		}
	}
}

// One organization that sends headers and withholds the bodies holds only a quarter of the slots
// (ADR-0012), so another is still served.
func TestAnOrganizationThatStallsBodiesCannotHoldEverySlot(t *testing.T) {
	db := testdb.Get(t)
	address, _ := startPipeline(t, db, "INGEST_REQUEST_TIMEOUT_MS", "20000", "INGEST_MAX_CONCURRENT_REQUESTS", "8")
	stalling, other := newProducer(t, db, address, testdb.CredentialOptions{}), newProducer(t, db, address, testdb.CredentialOptions{})
	// Two may wait for their body. After them, one at a time and more than there are slots, each is answered
	// at once: whichever of the three it is.
	const held, sent = 2, 12
	answers := make(chan string, sent)
	var conns []net.Conn
	for i := range sent {
		conn, err := net.Dial("tcp", address)
		if err != nil {
			t.Fatal(err)
		}
		defer conn.Close()
		conns = append(conns, conn)
		_, _ = io.WriteString(conn, "POST "+gateway.IngestPath+" HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\n"+
			"Authorization: Bearer "+stalling.token+"\r\nContent-Length: 1\r\n\r\n")
		go func() {
			raw, _ := io.ReadAll(conn)
			answers <- string(raw)
		}()
		if i < held {
			continue
		}
		select {
		case raw := <-answers:
			if !strings.HasPrefix(raw, "HTTP/1.1 429") || !strings.Contains(raw, "Retry-After: 1\r\n") {
				t.Fatalf("got %q, want 429 with Retry-After", raw)
			}
		case <-time.After(10 * time.Second):
			t.Fatal("more than a quarter of the slots are held")
		}
	}
	if r := other.send(t, event("served", `{}`)); r.Status != http.StatusOK {
		t.Fatalf("another organization got %d %s", r.Status, r.Raw)
	}
	// Hanging up frees the slots.
	for _, conn := range conns {
		_ = conn.Close()
	}
	deadline := time.Now().Add(10 * time.Second)
	for {
		if r := stalling.send(t, event("later", `{}`)); r.Status == http.StatusOK {
			return
		}
		if time.Now().After(deadline) {
			t.Fatal("the slots were not freed")
		}
		time.Sleep(10 * time.Millisecond)
	}
}
