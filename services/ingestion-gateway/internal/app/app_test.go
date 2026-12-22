package app

import (
	"bytes"
	"context"
	"errors"
	"io"
	"log/slog"
	"net"
	"net/http"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/AmarnathCKR/continuity-os/services/ingestion-gateway/internal/config"
	"github.com/AmarnathCKR/continuity-os/services/internal/platform/settings"
)

func TestRunRefusesAnotherProcesssDatabaseURLBeforeConnecting(t *testing.T) {
	env := map[string]string{
		"WORKER_DATABASE_URL": "postgresql://continuityos_worker:x@localhost:1/continuityos",
	}
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	ready := false
	err = Run(context.Background(), Options{
		Lookup:   func(name string) (string, bool) { v, ok := env[name]; return v, ok },
		Output:   io.Discard,
		Listener: listener,
		Ready:    func(string) { ready = true },
	})
	var cfgErr *settings.Error
	if !errors.As(err, &cfgErr) || !strings.Contains(err.Error(), "WORKER_DATABASE_URL") {
		t.Fatalf("got %v", err)
	}
	if ready {
		t.Fatal("the gateway started")
	}
}

// Request line and headers are limited to 16 KiB (ADR-0008, section 3).
func TestHeadersAreLimitedTo16KiB(t *testing.T) {
	server := newHTTPServer(config.Config{RequestTimeout: time.Second, MaxConcurrentRequests: 4},
		http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusNoContent) }),
		slog.New(slog.DiscardHandler), time.Now)
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	go func() { _ = server.Serve(listener) }()
	defer server.Close()

	send := func(headerBytes int) int {
		request := "GET / HTTP/1.1\r\nHost: x\r\n"
		padding := headerBytes - len(request) - len("X-Pad: \r\n\r\n")
		request += "X-Pad: " + strings.Repeat("a", padding) + "\r\n\r\n"
		if len(request) != headerBytes {
			t.Fatalf("built %d bytes", len(request))
		}
		conn, err := net.Dial("tcp", listener.Addr().String())
		if err != nil {
			t.Fatal(err)
		}
		defer conn.Close()
		_, _ = io.WriteString(conn, request)
		_ = conn.SetReadDeadline(time.Now().Add(2 * time.Second))
		status := make([]byte, 12)
		if _, err := io.ReadFull(conn, status); err != nil {
			t.Fatal(err)
		}
		var code int
		for _, c := range bytes.TrimSpace(status[9:12]) {
			code = code*10 + int(c-'0')
		}
		return code
	}
	if got := send(16 << 10); got != http.StatusNoContent {
		t.Fatalf("16 KiB of headers: %d", got)
	}
	if got := send(16<<10 + 1); got != http.StatusRequestHeaderFieldsTooLarge {
		t.Fatalf("16 KiB + 1 of headers: %d", got)
	}
}

// Connections that send nothing cannot keep others out: beyond the cap, the oldest connection that is
// not serving a request is closed, and the new one is served.
func TestIdleConnectionsCannotFillTheConnectionCap(t *testing.T) {
	server := newHTTPServer(config.Config{RequestTimeout: time.Second, MaxConcurrentRequests: 1},
		http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusNoContent) }),
		slog.New(slog.DiscardHandler), time.Now)
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	go func() { _ = server.Serve(listener) }()
	defer server.Close()

	// The cap is 4 x 1. Fill it with connections that never send a request.
	var idle []net.Conn
	for range connectionsPerRequestSlot {
		c, err := net.Dial("tcp", listener.Addr().String())
		if err != nil {
			t.Fatal(err)
		}
		defer c.Close()
		idle = append(idle, c)
		time.Sleep(10 * time.Millisecond) // So each has a distinct age.
	}
	client := &http.Client{Timeout: 2 * time.Second}
	response, err := client.Get("http://" + listener.Addr().String() + "/")
	if err != nil {
		t.Fatalf("a request beyond the cap was not served: %v", err)
	}
	_ = response.Body.Close()
	// The oldest waiting connection was the one closed.
	_ = idle[0].SetReadDeadline(time.Now().Add(2 * time.Second))
	if _, err := idle[0].Read(make([]byte, 1)); err == nil || errors.Is(err, os.ErrDeadlineExceeded) {
		t.Fatalf("the oldest idle connection is still open: %v", err)
	}
	_ = idle[3].SetReadDeadline(time.Now().Add(100 * time.Millisecond))
	if _, err := idle[3].Read(make([]byte, 1)); !errors.Is(err, os.ErrDeadlineExceeded) {
		t.Fatalf("a newer idle connection was closed: %v", err)
	}
}

// net/http keeps a connection whose body was not read open for half a second after the answer. Those
// connections serve nothing, so a flood of refused requests cannot fill the cap: each gets its answer,
// and so does everyone after them.
func TestRefusedRequestsCannotFillTheConnectionCap(t *testing.T) {
	server := newHTTPServer(config.Config{RequestTimeout: time.Second, MaxConcurrentRequests: 1},
		http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Connection", "close")
			_ = http.NewResponseController(w).SetReadDeadline(time.Now())
			w.WriteHeader(http.StatusUnauthorized)
		}),
		slog.New(slog.DiscardHandler), time.Now)
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	go func() { _ = server.Serve(listener) }()
	defer server.Close()

	client := &http.Client{Timeout: 2 * time.Second}
	for i := range 10 * connectionsPerRequestSlot {
		response, err := client.Post("http://"+listener.Addr().String()+"/", "application/json",
			bytes.NewReader(make([]byte, 64<<10)))
		if err != nil {
			t.Fatalf("request %d got no answer: %v", i, err)
		}
		_ = response.Body.Close()
		if response.StatusCode != http.StatusUnauthorized {
			t.Fatalf("request %d got %d", i, response.StatusCode)
		}
	}
}

// A handler that aborts sends nothing: an empty 200 would read as an accepted batch.
func TestAnAbortedRequestSendsNoAnswer(t *testing.T) {
	server := newHTTPServer(config.Config{RequestTimeout: time.Second, MaxConcurrentRequests: 1},
		http.HandlerFunc(func(http.ResponseWriter, *http.Request) { panic(http.ErrAbortHandler) }),
		slog.New(slog.DiscardHandler), time.Now)
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	go func() { _ = server.Serve(listener) }()
	defer server.Close()
	conn, err := net.Dial("tcp", listener.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	_, _ = io.WriteString(conn, "GET / HTTP/1.1\r\nHost: x\r\n\r\n")
	_ = conn.SetReadDeadline(time.Now().Add(2 * time.Second))
	if sent, err := io.ReadAll(conn); len(sent) > 0 || errors.Is(err, os.ErrDeadlineExceeded) {
		t.Fatalf("got %q, %v", sent, err)
	}
}
