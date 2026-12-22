// Package app starts the gateway: settings, database checks, then the HTTP server.
package app

import (
	"context"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"sync"
	"time"

	"github.com/AmarnathCKR/continuity-os/services/ingestion-gateway/internal/config"
	"github.com/AmarnathCKR/continuity-os/services/ingestion-gateway/internal/database"
	"github.com/AmarnathCKR/continuity-os/services/ingestion-gateway/internal/gateway"
	"github.com/AmarnathCKR/continuity-os/services/ingestion-gateway/internal/ingest"
	"go.opentelemetry.io/otel/metric"
	sdkmetric "go.opentelemetry.io/otel/sdk/metric"
)

// HTTP server limits (ADR-0008, section 3).
const (
	// net/http reads up to MaxHeaderBytes plus 4 KiB, so this caps the request line and headers at
	// 16 KiB.
	maxHeaderBytes    = 16<<10 - 4<<10
	readHeaderTimeout = 5 * time.Second
	idleTimeout       = 60 * time.Second
	startupTimeout    = 10 * time.Second
	// Shutdown waits for requests in flight for their timeout plus this margin, then closes them.
	shutdownMargin = 2 * time.Second
	// Open connections are capped at this many times INGEST_MAX_CONCURRENT_REQUESTS, so a flood of
	// connections cannot exhaust file descriptors.
	connectionsPerRequestSlot = 4
)

// Options are what main, or a test, provides.
type Options struct {
	// Reads a setting; os.LookupEnv outside tests.
	Lookup func(string) (string, bool)
	Output io.Writer
	// Optional. Listen here instead of on INGEST_HOST and INGEST_PORT.
	Listener net.Listener
	// Optional. Replaces the ingestion pipeline, for tests of the HTTP layer.
	Ingester gateway.Ingester
	// Optional. Records the gateway's metrics; tests read them through an in-memory reader. Without
	// one, a meter provider with no reader is used, so nothing is exported (ADR-0007, section 1).
	MeterProvider metric.MeterProvider
	// Optional. Called with the address once the gateway accepts connections.
	Ready func(address string)
}

// Run starts the gateway and serves until ctx ends. It returns an error if the gateway must not
// start or stopped unexpectedly.
func Run(ctx context.Context, opts Options) error {
	cfg, err := config.Load(opts.Lookup)
	if err != nil {
		return err
	}
	logger := NewLogger(cfg, opts.Output)

	store, err := database.Open(cfg.DatabaseURL, cfg.DBPoolMax)
	if err != nil {
		return err
	}
	defer store.Close()
	startupCtx, cancel := context.WithTimeout(ctx, startupTimeout)
	err = store.CheckStartup(startupCtx)
	cancel()
	if err != nil {
		return err
	}

	listener := opts.Listener
	if listener == nil {
		listener, err = net.Listen("tcp", cfg.Address())
		if err != nil {
			// The error names the address and the system's reason, such as the port being in use.
			return fmt.Errorf("cannot listen: %w", err)
		}
	}
	provider := opts.MeterProvider
	if provider == nil {
		provider = sdkmetric.NewMeterProvider()
	}
	meter := provider.Meter("continuityos/ingestion-gateway")
	ingester := opts.Ingester
	if ingester == nil {
		ingester, err = ingest.New(ingest.Options{Config: cfg, Store: store, Meter: meter})
		if err != nil {
			return fmt.Errorf("cannot create the metrics: %w", err)
		}
	}
	handler, err := gateway.New(gateway.Options{
		Config:   cfg,
		Store:    store,
		Ingester: ingester,
		Logger:   logger,
		Meter:    meter,
	})
	if err != nil {
		return fmt.Errorf("cannot create the metrics: %w", err)
	}
	// Requests do not inherit ctx, so a shutdown lets batches in flight finish.
	server := newHTTPServer(cfg, handler, logger, time.Now)

	served := make(chan error, 1)
	go func() { served <- server.Serve(listener) }()
	logger.Info("gateway started", slog.String("address", listener.Addr().String()),
		// What requests in flight can allocate at most; size the process for it.
		slog.Int64("memory_budget_mib", cfg.MemoryBudget()>>20))
	if opts.Ready != nil {
		opts.Ready(listener.Addr().String())
	}

	select {
	case err := <-served:
		return err
	case <-ctx.Done():
	}
	// Requests in flight finish within their own timeout. Any still running after it, plus a margin, are
	// closed, so the pool can then close.
	shutdownCtx, cancel := context.WithTimeout(context.Background(), cfg.RequestTimeout+shutdownMargin)
	defer cancel()
	if err := server.Shutdown(shutdownCtx); err != nil {
		_ = server.Close()
		<-served
		return fmt.Errorf("requests still running %s after the shutdown signal were closed: %w",
			cfg.RequestTimeout+shutdownMargin, err)
	}
	<-served
	logger.Info("gateway stopped")
	return nil
}

// newHTTPServer applies the HTTP server limits.
func newHTTPServer(cfg config.Config, handler http.Handler, logger *slog.Logger, now func() time.Time) *http.Server {
	guard := &connectionGuard{
		max:   connectionsPerRequestSlot * cfg.MaxConcurrentRequests,
		now:   now,
		conns: make(map[net.Conn]*connection),
	}
	return &http.Server{
		ConnState:         guard.track,
		ConnContext:       func(ctx context.Context, c net.Conn) context.Context { return context.WithValue(ctx, connKey{}, c) },
		Handler:           guard.release(handler),
		MaxHeaderBytes:    maxHeaderBytes,
		ReadHeaderTimeout: readHeaderTimeout,
		ReadTimeout:       readHeaderTimeout + cfg.RequestTimeout,
		WriteTimeout:      readHeaderTimeout + cfg.RequestTimeout,
		IdleTimeout:       idleTimeout,
		ErrorLog:          slog.NewLogLogger(logger.Handler(), slog.LevelWarn),
	}
}

// NewLogger writes JSON lines with the service's name, version and environment.
func NewLogger(cfg config.Config, output io.Writer) *slog.Logger {
	var handler slog.Handler
	if cfg.LogLevel == "silent" {
		handler = slog.DiscardHandler
	} else {
		handler = slog.NewJSONHandler(output, &slog.HandlerOptions{Level: level(cfg.LogLevel)})
	}
	return slog.New(handler).With(
		slog.String("service", "ingestion-gateway"),
		slog.String("version", cfg.AppVersion),
		slog.String("environment", cfg.AppEnv),
	)
}

// level maps the control API's level names onto slog's.
func level(name string) slog.Level {
	switch name {
	case "fatal", "error":
		return slog.LevelError
	case "warn":
		return slog.LevelWarn
	case "debug", "trace":
		return slog.LevelDebug
	default:
		return slog.LevelInfo
	}
}

// connectionGuard caps open connections. A connection beyond the cap closes the oldest one that is not
// serving a request: idle keep-alive connections, connections that have sent no request yet, and
// connections already answered. So none of them can keep producers or health checks out, and Accept
// never waits.
type connectionGuard struct {
	mu    sync.Mutex
	max   int
	now   func() time.Time
	conns map[net.Conn]*connection
}

type connection struct {
	active bool
	since  time.Time
}

// connKey is the request context's key for its connection.
type connKey struct{}

// release marks a connection as waiting once its request has been answered. net/http keeps one whose body
// was not read open for half a second after the answer, still in StateActive, so a flood of refused
// requests would otherwise fill the cap with connections that serve nothing.
func (g *connectionGuard) release(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		answered := false
		defer func() {
			// Sent first, so closing the connection early cannot lose the answer in net/http's buffer. Not
			// after a panic: flushing an aborted request would send an empty 200.
			if answered {
				_ = http.NewResponseController(w).Flush()
			}
			c, _ := r.Context().Value(connKey{}).(net.Conn)
			g.mu.Lock()
			defer g.mu.Unlock()
			if info := g.conns[c]; info != nil {
				info.active, info.since = false, g.now()
			}
		}()
		next.ServeHTTP(w, r)
		answered = true
	})
}

func (g *connectionGuard) track(c net.Conn, state http.ConnState) {
	g.mu.Lock()
	defer g.mu.Unlock()
	switch state {
	case http.StateNew:
		g.conns[c] = &connection{since: g.now()}
		if len(g.conns) > g.max {
			g.closeOldestWaiting(c)
		}
	case http.StateActive:
		if info := g.conns[c]; info != nil {
			info.active = true
		}
	case http.StateIdle:
		if info := g.conns[c]; info != nil {
			info.active, info.since = false, g.now()
		}
	case http.StateHijacked, http.StateClosed:
		delete(g.conns, c)
	}
}

// closeOldestWaiting closes the oldest connection that is not serving a request, other than the new
// one. If every other connection is serving a request, the new one is closed instead.
func (g *connectionGuard) closeOldestWaiting(newest net.Conn) {
	var oldest net.Conn
	var since time.Time
	for c, info := range g.conns {
		if c == newest || info.active {
			continue
		}
		if oldest == nil || info.since.Before(since) {
			oldest, since = c, info.since
		}
	}
	if oldest == nil {
		oldest = newest
	}
	_ = oldest.Close()
	delete(g.conns, oldest)
}
