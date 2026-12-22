//go:build integration

package app

import (
	"bytes"
	"context"
	"errors"
	"io"
	"net"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/AmarnathCKR/continuity-os/services/ingestion-gateway/internal/credential"
	"github.com/AmarnathCKR/continuity-os/services/ingestion-gateway/internal/gateway"
	"github.com/AmarnathCKR/continuity-os/services/internal/platform/postgres"
	"github.com/AmarnathCKR/continuity-os/services/internal/platform/testdb"
)

type acceptAll struct{}

func (acceptAll) Ingest(_ context.Context, r gateway.IngestRequest) (any, error) {
	if _, err := io.Copy(io.Discard, r.Body); err != nil {
		return nil, err
	}
	return map[string]string{"credential": r.Credential.ID}, nil
}

type lockedBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (b *lockedBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.Write(p)
}

func (b *lockedBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.String()
}

func gatewaySettings(databaseURL string, overrides ...string) func(string) (string, bool) {
	env := map[string]string{
		"APP_ENV": "test", "APP_VERSION": "test", "LOG_LEVEL": "debug",
		"INGEST_HOST": "127.0.0.1", "INGEST_PORT": "8090", "INGEST_DATABASE_URL": databaseURL,
		"INGEST_DB_POOL_MAX": "4", "INGEST_REQUEST_TIMEOUT_MS": "5000", "INGEST_MAX_BATCH_BYTES": "1048576",
		"INGEST_REQUESTS_PER_ADDRESS_PER_MINUTE": "600", "INGEST_FAILED_AUTH_PER_ADDRESS_PER_MINUTE": "60",
		"INGEST_MAX_CONCURRENT_REQUESTS": "32",
		"INGEST_MAX_EVENT_BYTES":         "262144", "INGEST_MAX_BATCH_EVENTS": "100",
		"INGEST_ALLOWED_CLOCK_SKEW_SECONDS": "300", "INGEST_RATE_LIMIT_PER_MINUTE": "600",
		"INGEST_BYTES_PER_MINUTE": "16777216", "TENANT_INGEST_RATE_PER_MINUTE": "1800",
		"TENANT_INGEST_BYTES_PER_MINUTE": "33554432", "INGEST_GLOBAL_BYTES_PER_MINUTE": "67108864",
	}
	for i := 0; i+1 < len(overrides); i += 2 {
		env[overrides[i]] = overrides[i+1]
	}
	return func(name string) (string, bool) { v, ok := env[name]; return v, ok }
}

// start runs the gateway until the test ends and returns its address and log.
func start(t *testing.T, databaseURL string) (string, *lockedBuffer) {
	t.Helper()
	address, logs, _ := startWith(t, gatewaySettings(databaseURL), acceptAll{})
	return address, logs
}

// startWith also returns a function that stops the gateway and waits for Run to return.
func startWith(t *testing.T, lookup func(string) (string, bool), ingester gateway.Ingester) (string, *lockedBuffer, func() error) {
	t.Helper()
	return startWithOptions(t, lookup, Options{Ingester: ingester})
}

// startWithOptions starts the gateway with base's ingester and meter provider.
func startWithOptions(t *testing.T, lookup func(string) (string, bool), base Options) (string, *lockedBuffer, func() error) {
	t.Helper()
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	logs := &lockedBuffer{}
	ctx, cancel := context.WithCancel(context.Background())
	ready := make(chan string, 1)
	done := make(chan error, 1)
	go func() {
		base.Lookup, base.Output, base.Listener = lookup, logs, listener
		base.Ready = func(address string) { ready <- address }
		done <- Run(ctx, base)
	}()
	// stop runs once; the test and its cleanup may both call it.
	var once sync.Once
	var stopErr error
	stop := func() error {
		once.Do(func() {
			cancel()
			select {
			case stopErr = <-done:
			case <-time.After(15 * time.Second):
				stopErr = errors.New("the gateway did not stop")
			}
		})
		return stopErr
	}
	select {
	case address := <-ready:
		// The test judges a stop it asked for; the cleanup judges only its own.
		var stoppedByTest atomic.Bool
		t.Cleanup(func() {
			if stoppedByTest.Load() {
				return
			}
			if err := stop(); err != nil {
				t.Errorf("shutdown: %v", err)
			}
		})
		return address, logs, func() error {
			stoppedByTest.Store(true)
			return stop()
		}
	case err := <-done:
		cancel()
		t.Fatalf("the gateway did not start: %v", err)
	case <-time.After(15 * time.Second):
		cancel()
		t.Fatal("the gateway did not start in time")
	}
	return "", nil, nil
}

func post(t *testing.T, address, token string) int {
	t.Helper()
	r, _ := http.NewRequest(http.MethodPost, "http://"+address+gateway.IngestPath, strings.NewReader(`{"events":[]}`))
	r.Header.Set("Content-Type", "application/json")
	r.Header.Set("Authorization", "Bearer "+token)
	response, err := http.DefaultClient.Do(r)
	if err != nil {
		t.Fatal(err)
	}
	_ = response.Body.Close()
	return response.StatusCode
}

func TestTheGatewayAuthenticatesAgainstPostgreSQL(t *testing.T) {
	db := testdb.Get(t)
	scope := db.CreateScope(t)
	token := func() string { return credential.Prefix + testdb.Random(21)[:42] + "Q" }
	valid, revoked, expired, unknown := token(), token(), token(), token()
	db.CreateCredential(t, scope, credential.Hash(valid), testdb.CredentialOptions{})
	db.CreateCredential(t, scope, credential.Hash(revoked), testdb.CredentialOptions{Revoked: true})
	db.CreateCredential(t, scope, credential.Hash(expired), testdb.CredentialOptions{Expired: true})

	address, logs := start(t, db.IngestURL)
	for tok, want := range map[string]int{valid: 200, revoked: 401, expired: 401, unknown: 401} {
		if got := post(t, address, tok); got != want {
			t.Errorf("status %d, want %d", got, want)
		}
	}
	response, err := http.Get("http://" + address + "/health/ready")
	if err != nil || response.StatusCode != 200 {
		t.Fatalf("ready: %v %v", response, err)
	}
	_ = response.Body.Close()

	// No known test token or its hash appears in the logs (plan, task 05).
	for _, tok := range []string{valid, revoked, expired, unknown} {
		if strings.Contains(logs.String(), tok[len(credential.Prefix):]) ||
			strings.Contains(logs.String(), credential.Hash(tok)) {
			t.Fatal("a token or its hash was logged")
		}
	}
	if !strings.Contains(logs.String(), `"cause_code":"credential_revoked"`) {
		t.Fatal("the reason for a 401 was not logged")
	}
}

func TestTheGatewayDoesNotStartWithAnUnsafeRole(t *testing.T) {
	db := testdb.Get(t)
	for name, url := range map[string]string{
		"worker":    db.WorkerURL,
		"superuser": db.AdminURL,
		"parameters logged on error": testdb.WithOptions(t, db.IngestURL,
			"-c log_parameter_max_length_on_error=-1"),
	} {
		t.Run(name, func(t *testing.T) {
			listener, err := net.Listen("tcp", "127.0.0.1:0")
			if err != nil {
				t.Fatal(err)
			}
			defer listener.Close()
			// If the gateway wrongly starts, stop it at once, so the test fails instead of serving.
			ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
			defer cancel()
			started := false
			err = Run(ctx, Options{
				Lookup: gatewaySettings(url), Output: io.Discard, Listener: listener,
				Ready: func(string) { started = true; cancel() },
			})
			var unsafe *postgres.UnsafeSessionError
			if !errors.As(err, &unsafe) || started {
				t.Fatalf("got %v, started %v", err, started)
			}
		})
	}
}

// slowIngester holds a request until released.
type slowIngester struct {
	entered chan struct{}
	release chan struct{}
}

func (s slowIngester) Ingest(_ context.Context, r gateway.IngestRequest) (any, error) {
	s.entered <- struct{}{}
	<-s.release
	if _, err := io.Copy(io.Discard, r.Body); err != nil {
		return nil, err
	}
	return map[string]string{"credential": r.Credential.ID}, nil
}

// A shutdown lets a batch in flight finish, then stops.
func TestShutdownLetsRequestsInFlightFinish(t *testing.T) {
	db := testdb.Get(t)
	scope := db.CreateScope(t)
	token := credential.Prefix + testdb.Random(21)[:42] + "Z"
	db.CreateCredential(t, scope, credential.Hash(token), testdb.CredentialOptions{})
	ingester := slowIngester{entered: make(chan struct{}, 1), release: make(chan struct{})}
	address, _, stop := startWith(t, gatewaySettings(db.IngestURL), ingester)

	status := make(chan int, 1)
	go func() {
		r, _ := http.NewRequest(http.MethodPost, "http://"+address+gateway.IngestPath, strings.NewReader(`{"events":[]}`))
		r.Header.Set("Content-Type", "application/json")
		r.Header.Set("Authorization", "Bearer "+token)
		response, err := http.DefaultClient.Do(r)
		if err != nil {
			status <- -1
			return
		}
		_ = response.Body.Close()
		status <- response.StatusCode
	}()
	select {
	case <-ingester.entered:
	case <-time.After(10 * time.Second):
		t.Fatal("the request did not reach the ingester")
	}
	stopped := make(chan error, 1)
	go func() { stopped <- stop() }()
	time.Sleep(200 * time.Millisecond)
	close(ingester.release)
	if got := <-status; got != 200 {
		t.Fatalf("the request in flight got %d", got)
	}
	if err := <-stopped; err != nil {
		t.Fatal(err)
	}
}

// stuckIngester never returns until the test ends, ignoring its deadline.
type stuckIngester struct {
	entered chan struct{}
	release chan struct{}
}

func (s stuckIngester) Ingest(context.Context, gateway.IngestRequest) (any, error) {
	s.entered <- struct{}{}
	<-s.release
	return nil, errors.New("released")
}

// A request still running after its timeout plus the margin is closed, and the gateway stops anyway.
func TestShutdownClosesRequestsThatOutliveTheirTimeout(t *testing.T) {
	db := testdb.Get(t)
	scope := db.CreateScope(t)
	token := credential.Prefix + testdb.Random(21)[:42] + "Y"
	db.CreateCredential(t, scope, credential.Hash(token), testdb.CredentialOptions{})
	ingester := stuckIngester{entered: make(chan struct{}, 1), release: make(chan struct{})}
	defer close(ingester.release)
	address, _, stop := startWith(t, gatewaySettings(db.IngestURL, "INGEST_REQUEST_TIMEOUT_MS", "500"), ingester)

	clientDone := make(chan error, 1)
	go func() {
		r, _ := http.NewRequest(http.MethodPost, "http://"+address+gateway.IngestPath, strings.NewReader(`{"events":[]}`))
		r.Header.Set("Content-Type", "application/json")
		r.Header.Set("Authorization", "Bearer "+token)
		response, err := http.DefaultClient.Do(r)
		if err == nil {
			_ = response.Body.Close()
		}
		clientDone <- err
	}()
	select {
	case <-ingester.entered:
	case <-time.After(10 * time.Second):
		t.Fatal("the request did not reach the ingester")
	}
	started := time.Now()
	err := stop()
	if err == nil || !strings.Contains(err.Error(), "were closed") {
		t.Fatalf("got %v, want the forced close reported", err)
	}
	// 500 ms plus the 2 s margin, with room for a slow machine.
	if elapsed := time.Since(started); elapsed < 2*time.Second || elapsed > 6*time.Second {
		t.Fatalf("stopped after %v", elapsed)
	}
	// The stuck request's connection was closed, not left open.
	select {
	case err := <-clientDone:
		if err == nil {
			t.Fatal("the stuck request got a response")
		}
	case <-time.After(2 * time.Second):
		t.Fatal("the stuck request's connection was left open")
	}
}
