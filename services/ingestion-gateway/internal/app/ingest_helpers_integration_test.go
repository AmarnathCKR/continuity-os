//go:build integration

package app

import (
	"bytes"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/AmarnathCKR/continuity-os/services/ingestion-gateway/internal/credential"
	"github.com/AmarnathCKR/continuity-os/services/ingestion-gateway/internal/gateway"
	"github.com/AmarnathCKR/continuity-os/services/ingestion-gateway/internal/ingest"
	"github.com/AmarnathCKR/continuity-os/services/ingestion-gateway/internal/testdb"
)

// producer is a credential's holder, sending to a running gateway.
type producer struct {
	db           testdb.DB
	scope        testdb.Scope
	credentialID string
	token        string
	address      string
}

func newToken() string {
	b := make([]byte, 32)
	_, _ = rand.Read(b)
	return credential.Prefix + base64.RawURLEncoding.EncodeToString(b)
}

// newProducer creates an organization and a credential for it.
func newProducer(t *testing.T, db testdb.DB, address string, o testdb.CredentialOptions) producer {
	t.Helper()
	p := producer{db: db, scope: db.CreateScope(t), token: newToken(), address: address}
	p.credentialID = db.CreateCredential(t, p.scope, credential.Hash(p.token), o)
	return p
}

// reply is one response. Body is set for a 200, Code for an error.
type reply struct {
	Status int
	Header http.Header
	Body   ingest.Response
	Code   string
	Raw    string
}

// try sends events and may be called from any goroutine.
func (p producer) try(events ...string) (reply, error) {
	body := `{"events":[` + strings.Join(events, ",") + `]}`
	r, err := http.NewRequest(http.MethodPost, "http://"+p.address+gateway.IngestPath, strings.NewReader(body))
	if err != nil {
		return reply{}, err
	}
	r.Header.Set("Content-Type", "application/json")
	r.Header.Set("Authorization", "Bearer "+p.token)
	response, err := http.DefaultClient.Do(r)
	if err != nil {
		return reply{}, err
	}
	defer response.Body.Close()
	raw, err := io.ReadAll(response.Body)
	if err != nil {
		return reply{}, err
	}
	out := reply{Status: response.StatusCode, Header: response.Header, Raw: string(raw)}
	if response.StatusCode == http.StatusOK {
		decoder := json.NewDecoder(bytes.NewReader(raw))
		decoder.DisallowUnknownFields()
		return out, decoder.Decode(&out.Body)
	}
	var failure struct {
		Error struct{ Code string }
	}
	err = json.Unmarshal(raw, &failure)
	out.Code = failure.Error.Code
	return out, err
}

// send is try for the test's own goroutine.
func (p producer) send(t *testing.T, events ...string) reply {
	t.Helper()
	r, err := p.try(events...)
	if err != nil {
		t.Fatal(err)
	}
	return r
}

// event returns a valid event with the given id. extra is more members, such as `"sequence":1`; it may
// not repeat one that is set here. data is the event's data object.
func event(id, data string, extra ...string) string {
	members := append([]string{
		`"specversion":"1.0"`, `"id":"` + id + `"`, `"source":"/checkout"`, `"type":"order.created"`,
		`"time":"` + time.Now().UTC().Format("2006-01-02T15:04:05Z") + `"`, `"correlationid":"c-1"`,
		`"data":` + data,
	}, extra...)
	return "{" + strings.Join(members, ",") + "}"
}

// rows counts the credential's stored events, and how many of them are queued.
func (p producer) rows(t *testing.T) (stored, queued int) {
	t.Helper()
	p.db.QueryRow(t, `SELECT count(*), count(o.record_id) FROM continuityos.event_inbox AS i
LEFT JOIN continuityos.event_outbox AS o ON o.record_id = i.id AND o.tenant_id = i.tenant_id
WHERE i.credential_id = $1`, []any{&stored, &queued}, p.credentialID)
	return stored, queued
}
