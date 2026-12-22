package gateway

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/AmarnathCKR/continuity-os/services/ingestion-gateway/internal/config"
	"github.com/AmarnathCKR/continuity-os/services/ingestion-gateway/internal/credential"
	"github.com/AmarnathCKR/continuity-os/services/ingestion-gateway/internal/database"
	"github.com/AmarnathCKR/continuity-os/services/ingestion-gateway/internal/ratelimit"
	"go.opentelemetry.io/otel/metric"
	sdkmetric "go.opentelemetry.io/otel/sdk/metric"
)

// Tokens are built at run time, so secret scanners do not flag this file.
func token(fill string) string { return credential.Prefix + strings.Repeat(fill, 43) }

var (
	validToken   = token("v")
	otherToken   = token("o")
	revokedToken = token("r")
	expiredToken = token("e")
	readerToken  = token("s")
	// Of another organization than the others.
	secondOrganizationToken = token("t")
	unknownToken            = token("u")
)

type fakeStore struct {
	mu          sync.Mutex
	credentials map[string]credential.Credential
	lookups     int
	pings       int
	err         error
	pingErr     error
	// When set, lookups wait for the request's context to end.
	blockLookups bool
}

func (f *fakeStore) set(token string, c credential.Credential) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.credentials[credential.Hash(token)] = c
}

func newFakeStore() *fakeStore {
	return &fakeStore{credentials: map[string]credential.Credential{
		credential.Hash(validToken):              {ID: "cred-valid", TenantID: "tenant-1", EnvironmentID: "env-1", CanWrite: true},
		credential.Hash(otherToken):              {ID: "cred-other", TenantID: "tenant-1", EnvironmentID: "env-1", CanWrite: true},
		credential.Hash(revokedToken):            {ID: "cred-revoked", TenantID: "tenant-1", CanWrite: true, Revoked: true},
		credential.Hash(expiredToken):            {ID: "cred-expired", TenantID: "tenant-1", CanWrite: true, Expired: true},
		credential.Hash(readerToken):             {ID: "cred-scope", TenantID: "tenant-1"},
		credential.Hash(secondOrganizationToken): {ID: "cred-second", TenantID: "tenant-2", EnvironmentID: "env-2", CanWrite: true},
	}}
}

func (f *fakeStore) FindCredential(ctx context.Context, hash string) (*credential.Credential, error) {
	f.mu.Lock()
	f.lookups++
	block := f.blockLookups
	f.mu.Unlock()
	if block {
		<-ctx.Done()
		return nil, fmt.Errorf("lookup: %w", database.ErrUnavailable)
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.err != nil {
		return nil, f.err
	}
	if c, ok := f.credentials[hash]; ok {
		return &c, nil
	}
	return nil, nil
}

func (f *fakeStore) Ping(context.Context) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.pings++
	return f.pingErr
}

func (f *fakeStore) lookupCount() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.lookups
}

// stubIngester stands in for task 05b: it reads the whole body and reports what it received.
type stubIngester struct {
	mu       sync.Mutex
	requests []IngestRequest
	bodies   []string
	block    chan struct{}
	entered  chan struct{}
	err      error
	panics   bool
	// Refuse with this error before reading the body.
	refuse error
	aborts bool
}

func (s *stubIngester) Ingest(_ context.Context, r IngestRequest) (any, error) {
	if s.entered != nil {
		s.entered <- struct{}{}
	}
	if s.block != nil {
		<-s.block
	}
	if s.panics {
		panic("event data " + readerToken)
	}
	if s.refuse != nil {
		return nil, s.refuse
	}
	if s.aborts {
		panic(http.ErrAbortHandler)
	}
	body, err := io.ReadAll(r.Body)
	if err != nil {
		return nil, err
	}
	s.mu.Lock()
	s.requests = append(s.requests, r)
	s.bodies = append(s.bodies, string(body))
	s.mu.Unlock()
	if s.err != nil {
		return nil, s.err
	}
	return map[string]string{"credential": r.Credential.ID}, nil
}

type clock struct {
	mu sync.Mutex
	t  time.Time
}

func (c *clock) Now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.t
}

func (c *clock) Advance(d time.Duration) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.t = c.t.Add(d)
}

type harness struct {
	reader   *sdkmetric.ManualReader
	meter    metric.Meter
	gateway  *Server
	server   *httptest.Server
	store    *fakeStore
	ingester *stubIngester
	clock    *clock
	logs     *syncBuffer
}

type syncBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (b *syncBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.Write(p)
}

func (b *syncBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.String()
}

func testConfig() config.Config {
	return config.Config{
		AppEnv: "test", AppVersion: "test", LogLevel: "debug",
		RequestTimeout: 5 * time.Second, MaxBatchBytes: 1 << 20,
		RequestsPerAddressPerMinute: 600, FailedAuthPerAddressPerMinute: 60, MaxConcurrentRequests: 64,
	}
}

func newHarness(t *testing.T, change func(*config.Config, *stubIngester)) *harness {
	t.Helper()
	return newPreparedHarness(t, change, nil)
}

// newPreparedHarness lets prepare change the Server before it serves anything.
func newPreparedHarness(t *testing.T, change func(*config.Config, *stubIngester), prepare func(*Server)) *harness {
	t.Helper()
	cfg := testConfig()
	h := &harness{
		store:    newFakeStore(),
		ingester: &stubIngester{},
		clock:    &clock{t: time.Date(2026, 12, 22, 9, 0, 0, 0, time.UTC)},
		logs:     &syncBuffer{},
	}
	h.reader = sdkmetric.NewManualReader()
	h.meter = sdkmetric.NewMeterProvider(sdkmetric.WithReader(h.reader)).Meter("test")
	if change != nil {
		change(&cfg, h.ingester)
	}
	server, err := New(Options{
		Config:   cfg,
		Store:    h.store,
		Ingester: h.ingester,
		Logger:   slog.New(slog.NewJSONHandler(h.logs, &slog.HandlerOptions{Level: slog.LevelDebug})),
		Now:      h.clock.Now,
		Meter:    h.meter,
	})
	if err != nil {
		t.Fatal(err)
	}
	h.gateway = server
	if prepare != nil {
		prepare(h.gateway)
	}
	h.server = httptest.NewServer(h.gateway)
	t.Cleanup(h.server.Close)
	return h
}

const body = `{"events":[]}`

func (h *harness) post(t *testing.T, authorization string, edit func(*http.Request)) *http.Response {
	t.Helper()
	r, err := http.NewRequest(http.MethodPost, h.server.URL+IngestPath, strings.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	r.Header.Set("Content-Type", "application/json")
	if authorization != "" {
		r.Header.Set("Authorization", authorization)
	}
	if edit != nil {
		edit(r)
	}
	response, err := http.DefaultClient.Do(r)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = response.Body.Close() })
	return response
}

func bearer(token string) string { return "Bearer " + token }

// status sends an ingest request and returns its status, or -1. Safe in goroutines other than the
// test's, unlike post.
func status(h *harness, authorization string) int {
	r, _ := http.NewRequest(http.MethodPost, h.server.URL+IngestPath, strings.NewReader(body))
	r.Header.Set("Content-Type", "application/json")
	r.Header.Set("Authorization", authorization)
	response, err := http.DefaultClient.Do(r)
	if err != nil {
		return -1
	}
	_ = response.Body.Close()
	return response.StatusCode
}

// expectError checks the status and the standard error envelope.
func expectError(t *testing.T, r *http.Response, status int, code Code) {
	t.Helper()
	if r.StatusCode != status {
		t.Fatalf("status %d, want %d", r.StatusCode, status)
	}
	var e envelope
	if err := json.NewDecoder(r.Body).Decode(&e); err != nil {
		t.Fatalf("not an error envelope: %v", err)
	}
	if e.Error.Code != code || e.Error.Message == "" || e.Error.RequestID != r.Header.Get(requestIDHeader) {
		t.Fatalf("envelope %+v, want code %s and the response's request ID", e.Error, code)
	}
	if r.Header.Get("Content-Type") != "application/json; charset=utf-8" {
		t.Fatalf("content type %q", r.Header.Get("Content-Type"))
	}
}

func TestAValidTokenReachesTheIngesterWithItsCredentialAndBody(t *testing.T) {
	h := newHarness(t, nil)
	r := h.post(t, bearer(validToken), nil)
	if r.StatusCode != http.StatusOK {
		t.Fatalf("status %d", r.StatusCode)
	}
	if len(h.ingester.requests) != 1 {
		t.Fatal("the ingester was not called once")
	}
	got := h.ingester.requests[0]
	if got.Credential.ID != "cred-valid" || got.ContentLength != int64(len(body)) || h.ingester.bodies[0] != body {
		t.Fatalf("ingester got %+v and %q", got.Credential, h.ingester.bodies[0])
	}
	if got.RequestID != r.Header.Get(requestIDHeader) {
		t.Fatal("the ingester got another request ID")
	}
}

func TestRefusedCredentialsGet401(t *testing.T) {
	cases := map[string]string{
		"missing":            "",
		"malformed":          "Bearer cos_agent_short",
		"user access token":  "Bearer eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ4In0.c2ln",
		"unknown":            bearer(unknownToken),
		"revoked":            bearer(revokedToken),
		"expired":            bearer(expiredToken),
		"without the scope":  bearer(readerToken),
		"basic scheme":       "Basic " + validToken,
		"two schemes spaces": "Bearer  " + validToken,
	}
	for name, authorization := range cases {
		t.Run(name, func(t *testing.T) {
			h := newHarness(t, nil)
			expectError(t, h.post(t, authorization, nil), http.StatusUnauthorized, CodeUnauthenticated)
			if len(h.ingester.requests) != 0 {
				t.Fatal("the ingester ran")
			}
		})
	}
}

func TestMalformedTokensNeverReachTheDatabase(t *testing.T) {
	h := newHarness(t, nil)
	for _, authorization := range []string{"", "Bearer x", "Bearer " + validToken + "x", "Token " + validToken} {
		h.post(t, authorization, nil)
	}
	if h.store.lookupCount() != 0 {
		t.Fatalf("%d lookups for malformed tokens", h.store.lookupCount())
	}
}

func TestContentChecks(t *testing.T) {
	cases := []struct {
		name   string
		edit   func(*http.Request)
		status int
		code   Code
	}{
		{"no content type", func(r *http.Request) { r.Header.Del("Content-Type") }, 415, CodeUnsupportedMediaType},
		{"text", func(r *http.Request) { r.Header.Set("Content-Type", "text/plain") }, 415, CodeUnsupportedMediaType},
		{"cloudevents batch", func(r *http.Request) {
			r.Header.Set("Content-Type", "application/cloudevents-batch+json")
		}, 415, CodeUnsupportedMediaType},
		{"latin-1", func(r *http.Request) {
			r.Header.Set("Content-Type", "application/json; charset=iso-8859-1")
		}, 415, CodeUnsupportedMediaType},
		{"another parameter", func(r *http.Request) {
			r.Header.Set("Content-Type", "application/json; profile=x")
		}, 415, CodeUnsupportedMediaType},
		{"two content types", func(r *http.Request) {
			r.Header.Add("Content-Type", "application/json")
		}, 415, CodeUnsupportedMediaType},
		{"gzip", func(r *http.Request) { r.Header.Set("Content-Encoding", "gzip") }, 415, CodeUnsupportedMediaType},
		{"identity then gzip", func(r *http.Request) {
			r.Header.Set("Content-Encoding", "identity, gzip")
		}, 415, CodeUnsupportedMediaType},
		{"chunked", func(r *http.Request) { r.ContentLength = -1 }, 411, CodeLengthRequired},
		{"too large", func(r *http.Request) {
			big := strings.Repeat(" ", 1<<20+1)
			r.Body, r.ContentLength = io.NopCloser(strings.NewReader(big)), int64(len(big))
		}, 413, CodePayloadTooLarge},
		{"utf-8 charset", func(r *http.Request) {
			r.Header.Set("Content-Type", "application/json; charset=UTF-8")
		}, 200, ""},
		{"identity", func(r *http.Request) { r.Header.Set("Content-Encoding", "identity") }, 200, ""},
		{"exactly the limit", func(r *http.Request) {
			exact := strings.Repeat(" ", 1<<20)
			r.Body, r.ContentLength = io.NopCloser(strings.NewReader(exact)), int64(len(exact))
		}, 200, ""},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			h := newHarness(t, nil)
			r := h.post(t, bearer(validToken), c.edit)
			if c.status == 200 {
				if r.StatusCode != 200 {
					t.Fatalf("status %d", r.StatusCode)
				}
				return
			}
			expectError(t, r, c.status, c.code)
			// Checked before the token, so nothing reached the database.
			if h.store.lookupCount() != 0 {
				t.Fatal("the credential was looked up")
			}
		})
	}
}

// rawRequest sends bytes on a new connection and returns everything the server sent before closing
// it, or what it had sent when the deadline passed, and whether it closed.
func rawRequest(t *testing.T, address, request string) (string, bool) {
	t.Helper()
	conn, err := net.Dial("tcp", address)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	if _, err := io.WriteString(conn, request); err != nil {
		t.Fatal(err)
	}
	_ = conn.SetReadDeadline(time.Now().Add(2 * time.Second))
	received, err := io.ReadAll(conn)
	var netErr net.Error
	timedOut := errors.As(err, &netErr) && netErr.Timeout()
	return string(received), !timedOut
}

func TestARequestWithoutContentLengthGets411(t *testing.T) {
	h := newHarness(t, nil)
	response, closed := rawRequest(t, h.server.Listener.Addr().String(),
		"POST "+IngestPath+" HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\n"+
			"Authorization: "+bearer(validToken)+"\r\nConnection: close\r\n\r\n")
	if !strings.HasPrefix(response, "HTTP/1.1 411 ") || !closed {
		t.Fatalf("got %q", response)
	}
}

// The body of a request that fails before authentication is never read: the response is sent
// without waiting for the body, no 100 Continue is sent, and the connection is closed instead of
// drained.
func TestAnUnauthenticatedBodyIsNeverRead(t *testing.T) {
	h := newHarness(t, nil)
	for name, authorization := range map[string]func() string{
		"unknown token":   func() string { return bearer(randomToken()) },
		"malformed token": func() string { return "Bearer nope" },
	} {
		t.Run(name, func(t *testing.T) {
			for _, expect := range []string{"", "Expect: 100-continue\r\n"} {
				// A fresh unknown token each time, so each request reaches the lookup.
				// Declares 1000 bytes and sends none of them.
				response, closed := rawRequest(t, h.server.Listener.Addr().String(),
					"POST "+IngestPath+" HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\n"+
						"Content-Length: 1000\r\n"+expect+"Authorization: "+authorization()+"\r\n\r\n")
				if !strings.HasPrefix(response, "HTTP/1.1 401 ") {
					t.Fatalf("%q", response)
				}
				if strings.Contains(response, "100 Continue") {
					t.Fatal("asked the client for the body")
				}
				if !closed {
					t.Fatal("the connection stayed open, waiting for the body")
				}
			}
		})
	}
}

func TestTheAddressLimitIgnoresForwardedFor(t *testing.T) {
	h := newHarness(t, func(c *config.Config, _ *stubIngester) { c.RequestsPerAddressPerMinute = 3 })
	for i := range 3 {
		r := h.post(t, bearer(validToken), func(r *http.Request) {
			r.Header.Set("X-Forwarded-For", fmt.Sprintf("10.0.0.%d", i))
		})
		if r.StatusCode != 200 {
			t.Fatalf("request %d: %d", i+1, r.StatusCode)
		}
	}
	r := h.post(t, bearer(validToken), func(r *http.Request) { r.Header.Set("X-Forwarded-For", "10.9.9.9") })
	expectError(t, r, http.StatusTooManyRequests, CodeRateLimited)
	// 3 a minute refill one every 20 seconds.
	if r.Header.Get("Retry-After") != "20" {
		t.Fatalf("Retry-After %q", r.Header.Get("Retry-After"))
	}
	h.clock.Advance(20 * time.Second)
	if h.post(t, bearer(validToken), nil).StatusCode != 200 {
		t.Fatal("still refused after Retry-After")
	}
}

// randomToken is a well-formed token no credential has.
func randomToken() string {
	return credential.Prefix + strings.ReplaceAll(newUUID()+newUUID(), "-", "")[:43]
}

func TestTheFailedAuthenticationLimit(t *testing.T) {
	h := newHarness(t, func(c *config.Config, _ *stubIngester) { c.FailedAuthPerAddressPerMinute = 2 })
	// Malformed tokens never reach the database, so they use none of the limit (ADR-0009).
	for range 10 {
		expectError(t, h.post(t, "Bearer nope", nil), 401, CodeUnauthenticated)
	}
	expectError(t, h.post(t, bearer(randomToken()), nil), 401, CodeUnauthenticated)
	expectError(t, h.post(t, bearer(randomToken()), nil), 401, CodeUnauthenticated)
	lookups := h.store.lookupCount()
	r := h.post(t, bearer(randomToken()), nil)
	expectError(t, r, http.StatusTooManyRequests, CodeRateLimited)
	if r.Header.Get("Retry-After") != "30" {
		t.Fatalf("Retry-After %q", r.Header.Get("Retry-After"))
	}
	if h.store.lookupCount() != lookups {
		t.Fatal("a refused request reached the database")
	}
}

func TestSuccessfulAuthenticationsDoNotCountAsFailures(t *testing.T) {
	h := newHarness(t, func(c *config.Config, _ *stubIngester) { c.FailedAuthPerAddressPerMinute = 1 })
	for i := range 5 {
		if r := h.post(t, bearer(validToken), nil); r.StatusCode != 200 {
			t.Fatalf("request %d: %d", i+1, r.StatusCode)
		}
	}
	h.store.mu.Lock()
	h.store.err = fmt.Errorf("down: %w", database.ErrUnavailable)
	h.store.mu.Unlock()
	expectError(t, h.post(t, bearer(otherToken), nil), 503, CodeUnavailable)
	h.store.mu.Lock()
	h.store.err = nil
	h.store.mu.Unlock()
	// Neither the successes nor the outage used the one failure allowed.
	expectError(t, h.post(t, bearer(randomToken()), nil), 401, CodeUnauthenticated)
	expectError(t, h.post(t, bearer(randomToken()), nil), 429, CodeRateLimited)
}

// A token that failed in the last minute is refused again from memory: no lookup and no charge
// (ADR-0009).
func TestARepeatedFailureIsAnsweredFromMemory(t *testing.T) {
	h := newHarness(t, func(c *config.Config, _ *stubIngester) { c.FailedAuthPerAddressPerMinute = 2 })
	expectError(t, h.post(t, bearer(revokedToken), nil), 401, CodeUnauthenticated)
	lookups := h.store.lookupCount()
	for range 50 {
		expectError(t, h.post(t, bearer(revokedToken), nil), 401, CodeUnauthenticated)
	}
	if h.store.lookupCount() != lookups {
		t.Fatal("a repeated failure was looked up again")
	}
	// Only the first failure was charged.
	expectError(t, h.post(t, bearer(randomToken()), nil), 401, CodeUnauthenticated)
	expectError(t, h.post(t, bearer(randomToken()), nil), 429, CodeRateLimited)
	// After a minute the token is looked up again.
	h.clock.Advance(time.Minute)
	expectError(t, h.post(t, bearer(revokedToken), nil), 401, CodeUnauthenticated)
	if h.store.lookupCount() != lookups+2 {
		t.Fatalf("%d lookups, want %d", h.store.lookupCount(), lookups+2)
	}
}

// A producer with a wrong token cannot lock out a valid one at the same address (ADR-0008,
// section 3, and ADR-0009), even one that has not sent anything for a while.
func TestAWrongTokenCannotLockOutAValidOne(t *testing.T) {
	cases := map[string]string{
		"missing token":  "",
		"revoked token":  bearer(revokedToken),
		"unknown token":  bearer(unknownToken),
		"malformed":      "Bearer " + validToken[:20],
		"missing scheme": validToken,
	}
	for name, wrong := range cases {
		t.Run(name, func(t *testing.T) {
			h := newHarness(t, func(c *config.Config, _ *stubIngester) { c.FailedAuthPerAddressPerMinute = 3 })
			for range 100 {
				h.post(t, wrong, nil)
			}
			// The valid producer has never been seen at this address.
			if r := h.post(t, bearer(validToken), nil); r.StatusCode != 200 {
				t.Fatalf("valid request after the flood: %d", r.StatusCode)
			}
		})
	}
}

// Guessing with new random tokens is still bounded: once the limit is used up, a token not seen in
// the last minute waits, and one that matched recently does not.
func TestGuessingIsStillLimited(t *testing.T) {
	h := newHarness(t, func(c *config.Config, _ *stubIngester) { c.FailedAuthPerAddressPerMinute = 3 })
	if h.post(t, bearer(validToken), nil).StatusCode != 200 {
		t.Fatal("first request refused")
	}
	for range 10 {
		h.post(t, bearer(randomToken()), nil)
	}
	if h.store.lookupCount() != 1+3 {
		t.Fatalf("%d lookups, want 4", h.store.lookupCount())
	}
	if r := h.post(t, bearer(validToken), nil); r.StatusCode != 200 {
		t.Fatalf("a recently matched token was refused: %d", r.StatusCode)
	}
	expectError(t, h.post(t, bearer(otherToken), nil), 429, CodeRateLimited)
}

// The exemption ends on failure even when the memory of failures is full and records nothing, so a
// revoked token cannot keep reaching the database.
func TestARevokedCredentialLosesItsExemptionWhenFailuresAreNotRemembered(t *testing.T) {
	h := newPreparedHarness(t, func(c *config.Config, _ *stubIngester) { c.FailedAuthPerAddressPerMinute = 1 },
		func(s *Server) { s.failedTokens = ratelimit.NewRecent[failedLookup](time.Minute, 0, true, s.now) })
	if h.post(t, bearer(validToken), nil).StatusCode != 200 {
		t.Fatal("first request refused")
	}
	h.store.set(validToken, credential.Credential{ID: "cred-valid", TenantID: "tenant-1", CanWrite: true, Revoked: true})
	expectError(t, h.post(t, bearer(validToken), nil), 401, CodeUnauthenticated)
	lookups := h.store.lookupCount()
	expectError(t, h.post(t, bearer(validToken), nil), 429, CodeRateLimited)
	if h.store.lookupCount() != lookups {
		t.Fatal("the revoked token reached the database again")
	}
}

// A token whose credential is revoked while it is exempt loses the exemption, and its failure counts.
func TestARevokedCredentialLosesItsExemption(t *testing.T) {
	h := newHarness(t, func(c *config.Config, _ *stubIngester) { c.FailedAuthPerAddressPerMinute = 1 })
	if h.post(t, bearer(validToken), nil).StatusCode != 200 {
		t.Fatal("first request refused")
	}
	h.store.set(validToken, credential.Credential{ID: "cred-valid", TenantID: "tenant-1", CanWrite: true, Revoked: true})
	expectError(t, h.post(t, bearer(validToken), nil), 401, CodeUnauthenticated)
	lookups := h.store.lookupCount()
	expectError(t, h.post(t, bearer(validToken), nil), 401, CodeUnauthenticated)
	if h.store.lookupCount() != lookups {
		t.Fatal("the revoked token was looked up again within a minute")
	}
	// Its failure used the one unit allowed.
	expectError(t, h.post(t, bearer(randomToken()), nil), 429, CodeRateLimited)
}

func TestADatabaseOutageGives503AndNeverAcceptance(t *testing.T) {
	h := newHarness(t, nil)
	h.store.err = fmt.Errorf("finding a credential: %w", database.ErrUnavailable)
	expectError(t, h.post(t, bearer(validToken), nil), 503, CodeUnavailable)
	if len(h.ingester.requests) != 0 {
		t.Fatal("the ingester ran")
	}
}

func TestIngesterErrors(t *testing.T) {
	cases := []struct {
		err    error
		status int
		code   Code
	}{
		{fmt.Errorf("insert: %w", database.ErrUnavailable), 503, CodeUnavailable},
		{context.DeadlineExceeded, 503, CodeUnavailable},
		{&Error{Code: CodeRateLimited, Cause: "credential_limit", RetryAfter: 1500 * time.Millisecond}, 429, CodeRateLimited},
		{errors.New("unexpected"), 500, CodeInternal},
	}
	for _, c := range cases {
		h := newHarness(t, func(_ *config.Config, s *stubIngester) { s.err = c.err })
		r := h.post(t, bearer(validToken), nil)
		expectError(t, r, c.status, c.code)
		if c.code == CodeRateLimited && r.Header.Get("Retry-After") != "2" {
			t.Fatalf("Retry-After %q", r.Header.Get("Retry-After"))
		}
	}
}

func TestTheConcurrencyCapGives503(t *testing.T) {
	block := make(chan struct{})
	h := newHarness(t, func(c *config.Config, s *stubIngester) {
		c.MaxConcurrentRequests = 2
		s.block, s.entered = block, make(chan struct{}, 3)
	})
	released := false
	release := func() {
		if !released {
			released = true
			close(block)
		}
	}
	defer release()
	var wg sync.WaitGroup
	var ok atomic.Int32
	// From two organizations, since one alone may not hold every slot.
	for _, token := range []string{validToken, secondOrganizationToken} {
		wg.Go(func() {
			if status(h, bearer(token)) == 200 {
				ok.Add(1)
			}
		})
	}
	for range 2 {
		select {
		case <-h.ingester.entered:
		case <-time.After(5 * time.Second):
			t.Fatal("the first two requests did not reach the ingester")
		}
	}
	// A third request beyond the cap is refused at once. Without the cap it would wait in the ingester,
	// so the client gives up after a few seconds.
	client := &http.Client{Timeout: 3 * time.Second}
	r, _ := http.NewRequest(http.MethodPost, h.server.URL+IngestPath, strings.NewReader(body))
	r.Header.Set("Content-Type", "application/json")
	r.Header.Set("Authorization", bearer(validToken))
	response, err := client.Do(r)
	if err != nil {
		t.Fatalf("the third request was not refused: %v", err)
	}
	defer response.Body.Close()
	expectError(t, response, 503, CodeUnavailable)
	release()
	wg.Wait()
	if ok.Load() != 2 {
		t.Fatal("the requests holding the slots failed")
	}
	if h.post(t, bearer(validToken), nil).StatusCode != 200 {
		t.Fatal("a slot was not released")
	}
}

func TestAPanicGives500AndLogsNoDetail(t *testing.T) {
	h := newHarness(t, func(_ *config.Config, s *stubIngester) { s.panics = true })
	expectError(t, h.post(t, bearer(validToken), nil), 500, CodeInternal)
	if strings.Contains(h.logs.String(), "event data") {
		t.Fatal("the panic value was logged")
	}
}

func TestRequestIDs(t *testing.T) {
	h := newHarness(t, nil)
	supplied := "0194F1A2-7C3B-7D4E-8F90-0123456789AB"
	r := h.post(t, "", func(r *http.Request) { r.Header.Set(requestIDHeader, supplied) })
	if r.Header.Get(requestIDHeader) != strings.ToLower(supplied) {
		t.Fatalf("a UUID was not kept: %q", r.Header.Get(requestIDHeader))
	}
	r = h.post(t, "", func(r *http.Request) { r.Header.Set(requestIDHeader, "not-a-uuid") })
	if got := r.Header.Get(requestIDHeader); !uuidPattern.MatchString(got) || got[14] != '4' {
		t.Fatalf("an invalid ID was not replaced by a version 4 UUID: %q", got)
	}
}

func TestRoutes(t *testing.T) {
	h := newHarness(t, nil)
	get := func(path string) *http.Response {
		r, err := http.Get(h.server.URL + path)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = r.Body.Close() })
		return r
	}
	for _, path := range []string{"/health/live", "/health/ready"} {
		r := get(path)
		var status map[string]string
		if err := json.NewDecoder(r.Body).Decode(&status); err != nil || r.StatusCode != 200 || status["status"] != "ok" {
			t.Fatalf("%s: %d %v", path, r.StatusCode, status)
		}
	}
	h.store.mu.Lock()
	h.store.pingErr = &database.UnsafeSessionError{Problems: []string{"x"}}
	h.store.mu.Unlock()
	h.clock.Advance(time.Second)
	expectError(t, get("/health/ready"), 503, CodeUnavailable)
	if !strings.Contains(h.logs.String(), `"db_error":"unsafe session"`) {
		t.Fatal("the reason for the 503 was not logged")
	}
	expectError(t, get("/nowhere"), 404, CodeNotFound)
	expectError(t, get("//ingest/v1/events"), 404, CodeNotFound)
	r := get(IngestPath)
	expectError(t, r, 405, CodeMethodNotAllowed)
	if r.Header.Get("Allow") != http.MethodPost {
		t.Fatalf("Allow %q", r.Header.Get("Allow"))
	}
}

// Without an Ingester there is nothing to serve, so the route does not exist.
func TestWithoutAnIngesterThereIsNoIngestionRoute(t *testing.T) {
	store := newFakeStore()
	handler, err := New(Options{
		Config: testConfig(), Store: store, Logger: slog.New(slog.DiscardHandler),
	})
	if err != nil {
		t.Fatal(err)
	}
	server := httptest.NewServer(handler)
	defer server.Close()
	r, err := http.Post(server.URL+IngestPath, "application/json", strings.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	defer r.Body.Close()
	expectError(t, r, 404, CodeNotFound)
	if store.lookupCount() != 0 {
		t.Fatal("the credential was looked up")
	}
}

func TestNoTokenOrHashIsLogged(t *testing.T) {
	h := newHarness(t, nil)
	tokens := []string{validToken, otherToken, revokedToken, expiredToken, readerToken, unknownToken}
	for _, tok := range tokens {
		h.post(t, bearer(tok), nil)
	}
	h.post(t, "Bearer "+validToken+"x", nil)
	h.post(t, bearer(revokedToken), nil)
	logs := h.logs.String()
	for _, tok := range tokens {
		if strings.Contains(logs, tok[len(credential.Prefix):]) || strings.Contains(logs, credential.Hash(tok)) {
			t.Fatal("a token or its hash was logged")
		}
	}
	if strings.Contains(logs, credential.Prefix) || strings.Contains(strings.ToLower(logs), "bearer") {
		t.Fatal("authorization data was logged")
	}
	// The reason for a 401 is logged with the credential ID when one is known (ADR-0008, section 2).
	scanner := bufio.NewScanner(strings.NewReader(logs))
	var causes []string
	for scanner.Scan() {
		var line map[string]any
		if err := json.Unmarshal(scanner.Bytes(), &line); err != nil {
			t.Fatalf("not a JSON line: %q", scanner.Text())
		}
		if line["cause_code"] != nil {
			causes = append(causes, fmt.Sprint(line["cause_code"], " ", line["credential_id"]))
		}
	}
	want := []string{
		"credential_revoked cred-revoked", "credential_expired cred-expired", "credential_scope cred-scope",
		"unknown_credential <nil>", "malformed_token <nil>", "repeated_failure cred-revoked",
	}
	if strings.Join(causes, ",") != strings.Join(want, ",") {
		t.Fatalf("logged causes %v\nwant %v", causes, want)
	}
}

func TestAddressKey(t *testing.T) {
	cases := map[string]string{
		"192.0.2.1:1234":                    "192.0.2.1",
		"127.0.0.1:1":                       "127.0.0.0/8",
		"127.9.8.7:1":                       "127.0.0.0/8",
		"[::ffff:192.0.2.1]:1234":           "192.0.2.1",
		"[2001:db8:1:2:3:4:5:6]:1":          "2001:db8:1:2::/64",
		"[2001:db8:1:2:ffff:ffff:ffff:1]:9": "2001:db8:1:2::/64",
		"[2001:db8:1:3::1]:1":               "2001:db8:1:3::/64",
		"[::1]:80":                          "::/64",
		"not an address":                    "not an address",
	}
	for in, want := range cases {
		if got := addressKey(in); got != want {
			t.Errorf("%s: got %s want %s", in, got, want)
		}
	}
}

// A flood of readiness checks reaches the database at most once a second.
func TestReadinessPingsTheDatabaseAtMostOnceASecond(t *testing.T) {
	h := newHarness(t, nil)
	var wg sync.WaitGroup
	for range 20 {
		wg.Go(func() {
			r, err := http.Get(h.server.URL + "/health/ready")
			if err == nil {
				_ = r.Body.Close()
			}
		})
	}
	wg.Wait()
	h.clock.Advance(time.Second)
	r, err := http.Get(h.server.URL + "/health/ready")
	if err != nil {
		t.Fatal(err)
	}
	_ = r.Body.Close()
	h.store.mu.Lock()
	defer h.store.mu.Unlock()
	if h.store.pings != 2 {
		t.Fatalf("%d pings, want 2", h.store.pings)
	}
}

// A producer flooding from the same address cannot make the gateway look down: health checks do not
// count against the per-address limit, and every other route does.
func TestHealthChecksAreNotRateLimited(t *testing.T) {
	h := newHarness(t, func(c *config.Config, _ *stubIngester) { c.RequestsPerAddressPerMinute = 2 })
	get := func(path string) *http.Response {
		r, err := http.Get(h.server.URL + path)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = r.Body.Close() })
		return r
	}
	expectError(t, get("/nowhere"), 404, CodeNotFound)
	expectError(t, get("/nowhere"), 404, CodeNotFound)
	expectError(t, get("/nowhere"), 429, CodeRateLimited)
	expectError(t, h.post(t, bearer(validToken), nil), 429, CodeRateLimited)
	for range 5 {
		for _, path := range []string{"/health/live", "/health/ready"} {
			if r := get(path); r.StatusCode != 200 {
				t.Fatalf("%s: %d", path, r.StatusCode)
			}
		}
	}
}

// When the Ingester refuses before reading the body, as task 05b's credential limits will, the body is
// not read afterwards either.
func TestABodyTheIngesterDidNotReadIsNeverRead(t *testing.T) {
	h := newHarness(t, func(_ *config.Config, s *stubIngester) {
		s.refuse = &Error{Code: CodeRateLimited, Cause: "credential_limit", RetryAfter: time.Second}
	})
	response, closed := rawRequest(t, h.server.Listener.Addr().String(),
		"POST "+IngestPath+" HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\n"+
			"Content-Length: 1000\r\nAuthorization: "+bearer(validToken)+"\r\n\r\n")
	if !strings.HasPrefix(response, "HTTP/1.1 429 ") || !closed {
		t.Fatalf("got %q, closed %v", response, closed)
	}
}

// Whether a token fails does not depend on who sends it, so the memory is shared by all addresses.
func TestTheMemoryOfFailuresIsSharedByAllAddresses(t *testing.T) {
	h := newHarness(t, nil)
	send := func(remoteAddr string) {
		r := httptest.NewRequest(http.MethodPost, IngestPath, strings.NewReader(body))
		r.RemoteAddr = remoteAddr
		r.Header.Set("Content-Type", "application/json")
		r.Header.Set("Content-Length", fmt.Sprint(len(body)))
		r.Header.Set("Authorization", bearer(revokedToken))
		w := httptest.NewRecorder()
		h.gateway.ServeHTTP(w, r)
		if w.Code != 401 {
			t.Fatalf("%s: %d", remoteAddr, w.Code)
		}
	}
	send("192.0.2.1:1000")
	send("198.51.100.7:2000")
	if h.store.lookupCount() != 1 {
		t.Fatalf("%d lookups, want 1", h.store.lookupCount())
	}
}

// A client that hangs up during the lookup keeps its charge, so hanging up cannot be used to make
// lookups without limit.
func TestAClientThatHangsUpKeepsItsCharge(t *testing.T) {
	h := newHarness(t, func(c *config.Config, _ *stubIngester) { c.FailedAuthPerAddressPerMinute = 1 })
	h.store.mu.Lock()
	h.store.blockLookups = true
	h.store.mu.Unlock()
	ctx, cancel := context.WithTimeout(context.Background(), 200*time.Millisecond)
	defer cancel()
	// With no body, net/http notices the hang-up at once; with one, only once the body has been read.
	r, _ := http.NewRequestWithContext(ctx, http.MethodPost, h.server.URL+IngestPath, strings.NewReader(""))
	r.Header.Set("Content-Type", "application/json")
	r.Header.Set("Authorization", bearer(randomToken()))
	if response, err := http.DefaultClient.Do(r); err == nil {
		_ = response.Body.Close()
		t.Fatal("the request was answered")
	}
	deadline := time.Now().Add(5 * time.Second)
	for !strings.Contains(h.logs.String(), `"cause_code":"client_closed"`) {
		if time.Now().After(deadline) {
			t.Fatal("the hang-up was not logged as client_closed")
		}
		time.Sleep(10 * time.Millisecond)
	}
	h.store.mu.Lock()
	h.store.blockLookups = false
	h.store.mu.Unlock()
	expectError(t, h.post(t, bearer(randomToken()), nil), 429, CodeRateLimited)
}

// net/http's abort signal still aborts the response, and the request is logged first.
func TestAnAbortedRequestIsLogged(t *testing.T) {
	h := newHarness(t, func(_ *config.Config, s *stubIngester) { s.aborts = true })
	r, _ := http.NewRequest(http.MethodPost, h.server.URL+IngestPath, strings.NewReader(body))
	r.Header.Set("Content-Type", "application/json")
	r.Header.Set("Authorization", bearer(validToken))
	if response, err := http.DefaultClient.Do(r); err == nil {
		_ = response.Body.Close()
		t.Fatal("an aborted response arrived")
	}
	if !strings.Contains(h.logs.String(), `"cause_code":"aborted"`) ||
		!strings.Contains(h.logs.String(), `"credential_id":"cred-valid"`) {
		t.Fatalf("the abort was not logged: %s", h.logs.String())
	}
}

// When the memory of failures is full, a new failure still gets remembered: it evicts an older one.
func TestAFullMemoryOfFailuresStillRemembersNewOnes(t *testing.T) {
	h := newHarness(t, nil)
	send := func(token, remoteAddr string) {
		r := httptest.NewRequest(http.MethodPost, IngestPath, strings.NewReader(body))
		r.RemoteAddr = remoteAddr
		r.Header.Set("Content-Type", "application/json")
		r.Header.Set("Content-Length", fmt.Sprint(len(body)))
		r.Header.Set("Authorization", bearer(token))
		h.gateway.ServeHTTP(httptest.NewRecorder(), r)
	}
	// Fill it from many addresses, each within its own failed-authentication limit.
	for i := range ratelimit.MaxKeys {
		send(randomToken(), fmt.Sprintf("10.%d.%d.1:1", i/250, i%250))
	}
	lookups := h.store.lookupCount()
	fresh := randomToken()
	// From an address already known, because the per-address limiters are full too.
	send(fresh, "10.0.0.1:1")
	send(fresh, "10.0.0.1:1")
	if h.store.lookupCount() != lookups+1 {
		t.Fatalf("%d lookups for one token failing twice, want 1", h.store.lookupCount()-lookups)
	}
}

// A credential found revoked under its lock, after the first lookup accepted it, fails from then on like any
// other refused token: from memory, without another lookup.
func TestATokenRefusedDuringTheWriteIsRemembered(t *testing.T) {
	h := newHarness(t, func(_ *config.Config, i *stubIngester) {
		i.err = &Error{Code: CodeUnauthenticated, Cause: "credential_revoked"}
	})
	expectError(t, h.post(t, bearer(validToken), nil), http.StatusUnauthorized, CodeUnauthenticated)
	expectError(t, h.post(t, bearer(validToken), nil), http.StatusUnauthorized, CodeUnauthenticated)
	if got := h.store.lookupCount(); got != 1 {
		t.Fatalf("%d lookups, want 1", got)
	}
	if len(h.ingester.requests) != 1 {
		t.Fatalf("the ingester got %d requests, want 1", len(h.ingester.requests))
	}
}

// One organization may hold a quarter of the slots, whichever of its credentials it uses. Its next request
// is refused before the body is read, and another organization is served (ADR-0012).
func TestOneOrganizationMayHoldAQuarterOfTheSlots(t *testing.T) {
	block := make(chan struct{})
	h := newHarness(t, func(c *config.Config, s *stubIngester) {
		c.MaxConcurrentRequests = 8
		s.block, s.entered = block, make(chan struct{}, 10)
	})
	var wg sync.WaitGroup
	var release sync.Once
	defer release.Do(func() { close(block) })
	enter := func(token string) {
		t.Helper()
		wg.Go(func() {
			if got := status(h, bearer(token)); got != 200 {
				t.Errorf("a request holding a slot got %d", got)
			}
		})
		select {
		case <-h.ingester.entered:
		case <-time.After(5 * time.Second):
			t.Fatal("a request did not reach the ingester")
		}
	}
	enter(validToken)
	enter(otherToken)
	r := h.post(t, bearer(validToken), nil)
	expectError(t, r, 429, CodeRateLimited)
	if r.Header.Get("Retry-After") != "1" || !r.Close {
		t.Fatalf("Retry-After %q, close %v", r.Header.Get("Retry-After"), r.Close)
	}
	enter(secondOrganizationToken)
	release.Do(func() { close(block) })
	wg.Wait()
	if h.post(t, bearer(validToken), nil).StatusCode != 200 {
		t.Fatal("the organization's slots were not released")
	}
}
