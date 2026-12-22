// Package gateway serves the ingestion gateway's HTTP API. Requests are handled in the order of
// ADR-0007, section 3: the cheapest checks first, and nothing reaches PostgreSQL before the token's
// format is checked.
package gateway

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"strconv"
	"sync"
	"time"

	"github.com/AmarnathCKR/continuity-os/services/ingestion-gateway/internal/config"
	"github.com/AmarnathCKR/continuity-os/services/ingestion-gateway/internal/credential"
	"github.com/AmarnathCKR/continuity-os/services/ingestion-gateway/internal/database"
	"github.com/AmarnathCKR/continuity-os/services/ingestion-gateway/internal/ratelimit"
	"go.opentelemetry.io/otel/metric"
)

// IngestPath is the ingestion route (ADR-0006, section 1).
const IngestPath = "/ingest/v1/events"

// Store is the database access the HTTP layer needs.
type Store interface {
	FindCredential(ctx context.Context, tokenHash string) (*credential.Credential, error)
	Ping(ctx context.Context) error
}

// IngestRequest is an authenticated request whose body has not been read.
type IngestRequest struct {
	RequestID  string
	Credential credential.Credential
	// The token's hash, so the write transaction can read the credential again (ADR-0008, section 2).
	TokenHash string
	// When the gateway received the request.
	ReceivedAt time.Time
	// Reads at most ContentLength bytes.
	Body          io.Reader
	ContentLength int64
}

// Ingester runs the remaining steps of ADR-0007, section 3: credential limits, reading the body,
// validation and the write transaction. It returns the 200 response body, or an error: an *Error, or
// one wrapping database.ErrUnavailable for a 503.
type Ingester interface {
	Ingest(ctx context.Context, request IngestRequest) (any, error)
}

// Options configures a Server.
type Options struct {
	Config config.Config
	Store  Store
	// Nil serves no ingestion route.
	Ingester Ingester
	Logger   *slog.Logger
	// Records the request metrics. Nil records nothing.
	Meter metric.Meter
	// time.Now outside tests.
	Now func() time.Time
}

// Server is the gateway's HTTP handler.
type Server struct {
	cfg          config.Config
	store        Store
	ingester     Ingester
	log          *slog.Logger
	metrics      *metrics
	now          func() time.Time
	addressLimit *ratelimit.Limiter
	authLimit    *ratelimit.Limiter
	// Hashes of tokens that matched an active credential in the last minute.
	recentTokens *ratelimit.Recent[struct{}]
	// Hashes of well-formed tokens that failed authentication in the last minute, with why.
	failedTokens *ratelimit.Recent[failedLookup]
	slots        chan struct{}
	// Requests running per organization, so none can hold every slot (ADR-0012).
	organizationSlots *ratelimit.InFlight

	readyMu  sync.Mutex
	readyAt  time.Time
	readyErr error
}

// New returns a Server. It fails only if the meter refuses an instrument.
func New(opts Options) (*Server, error) {
	now := opts.Now
	if now == nil {
		now = time.Now
	}
	m, err := newMetrics(opts.Meter)
	if err != nil {
		return nil, err
	}
	return &Server{
		metrics:      m,
		cfg:          opts.Config,
		store:        opts.Store,
		ingester:     opts.Ingester,
		log:          opts.Logger,
		now:          now,
		addressLimit: ratelimit.New(opts.Config.RequestsPerAddressPerMinute, ratelimit.MaxKeys, now),
		authLimit:    ratelimit.New(opts.Config.FailedAuthPerAddressPerMinute, ratelimit.MaxKeys, now),
		// A full set of exemptions grants none to new tokens.
		recentTokens: ratelimit.NewRecent[struct{}](time.Minute, ratelimit.MaxKeys, false, now),
		// A full set of failures evicts one at random, so a flood of new failures cannot keep a
		// misconfigured producer's repeats from being remembered (ADR-0009).
		failedTokens:      ratelimit.NewRecent[failedLookup](time.Minute, ratelimit.MaxKeys, true, now),
		slots:             make(chan struct{}, opts.Config.MaxConcurrentRequests),
		organizationSlots: ratelimit.NewInFlight(max(1, opts.Config.MaxConcurrentRequests/organizationSlotShare)),
	}, nil
}

// organizationSlotShare is how much of the request slots one organization may hold: a quarter.
const organizationSlotShare = 4

// failedLookup is what is remembered of a failed authentication, so a repeat is logged like the first.
type failedLookup struct {
	refusal, credentialID, tenantID string
}

// exchange is one request's outcome, for its log line.
type exchange struct {
	requestID    string
	route        string
	status       int
	code         Code
	cause        string
	credentialID string
	tenantID     string
	// A safe description of a database failure: an SQLSTATE, a kind, or "unsafe session".
	dbError string
	// Whether the request body may still be unread, so the connection must close after the response.
	bodyUnread bool
}

// ServeHTTP applies the per-address limit to every route, then routes the request.
func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	start := s.now()
	ex := &exchange{
		requestID:  requestID(r),
		route:      "unknown",
		bodyUnread: r.ContentLength != 0 || len(r.TransferEncoding) > 0,
	}
	w.Header().Set(requestIDHeader, ex.requestID)
	defer func() {
		if recovered := recover(); recovered != nil {
			// net/http's own signal to abort a response must keep working, after it is logged.
			if recovered == http.ErrAbortHandler {
				ex.cause = "aborted"
				s.logExchange(r, ex, start)
				panic(recovered)
			}
			// The value can hold request data, so only the fact is logged.
			if ex.status == 0 {
				s.fail(w, ex, failure(CodeInternal, "panic"))
			} else {
				ex.cause = "panic"
			}
		}
		s.logExchange(r, ex, start)
	}()

	// Health checks do not count against the per-address limit, so a producer flooding from the same
	// address cannot make the gateway look down. They cannot load the database: readiness pings it at
	// most once a second.
	switch r.URL.Path {
	case "/health/live", "/health/ready":
	default:
		// Set now, so a request refused by the address limit is logged and counted on its route.
		if r.URL.Path == IngestPath && s.ingester != nil {
			ex.route = IngestPath
		}
		// 1. The per-address limit, keyed by the socket address (ADR-0007, section 3).
		if ok, wait := s.addressLimit.Take(addressKey(r.RemoteAddr), 1); !ok {
			s.fail(w, ex, rateLimited("address_limit", wait))
			return
		}
	}

	switch r.URL.Path {
	case "/health/live":
		ex.route = "/health/live"
		if s.allowMethod(w, ex, r, http.MethodGet) {
			s.respond(w, ex, http.StatusOK, map[string]string{"status": "ok"})
		}
	case "/health/ready":
		ex.route = "/health/ready"
		if s.allowMethod(w, ex, r, http.MethodGet) {
			s.ready(w, ex)
		}
	case IngestPath:
		if s.ingester == nil {
			s.fail(w, ex, failure(CodeNotFound, "route"))
			return
		}
		if s.allowMethod(w, ex, r, http.MethodPost) {
			s.ingest(w, r, ex, addressKey(r.RemoteAddr), start)
		}
	default:
		s.fail(w, ex, failure(CodeNotFound, "route"))
	}
}

func (s *Server) allowMethod(w http.ResponseWriter, ex *exchange, r *http.Request, method string) bool {
	if r.Method == method {
		return true
	}
	s.fail(w, ex, &Error{Code: CodeMethodNotAllowed, Cause: "method", Allow: method})
	return false
}

// readinessTTL is how long one database ping answers every readiness check, so a flood of checks
// reaches PostgreSQL at most once a second and never competes with ingestion for connections.
const (
	readinessTTL         = time.Second
	readinessPingTimeout = 2 * time.Second
)

func (s *Server) ready(w http.ResponseWriter, ex *exchange) {
	s.readyMu.Lock()
	if s.readyAt.IsZero() || s.now().Sub(s.readyAt) >= readinessTTL {
		ctx, cancel := context.WithTimeout(context.Background(), readinessPingTimeout)
		s.readyErr = s.store.Ping(ctx)
		cancel()
		s.readyAt = s.now()
	}
	err := s.readyErr
	s.readyMu.Unlock()
	if err != nil {
		ex.dbError = database.Describe(err)
		s.fail(w, ex, failure(CodeUnavailable, "database"))
		return
	}
	s.respond(w, ex, http.StatusOK, map[string]string{"status": "ok"})
}

// ingest runs steps 2 to 4 of ADR-0007, section 3, then hands the request to the Ingester.
func (s *Server) ingest(w http.ResponseWriter, r *http.Request, ex *exchange, address string, start time.Time) {
	// 2. HTTP limits. Header size and read timeouts are the http.Server's.
	select {
	case s.slots <- struct{}{}:
		defer func() { <-s.slots }()
	default:
		s.fail(w, ex, failure(CodeUnavailable, "concurrency_limit"))
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), s.cfg.RequestTimeout)
	defer cancel()
	if err := checkHeaders(r, s.cfg.MaxBatchBytes); err != nil {
		s.fail(w, ex, err)
		return
	}

	// 3. The token's format, then the failed-authentication limit, which bounds credential lookups
	// (ADR-0008, section 3, as amended by ADR-0009):
	//   - a malformed token is refused without a lookup, so it uses none of the limit;
	//   - a token that failed in the last minute is refused again without a lookup or a charge, so one
	//     misconfigured producer cannot use up the limit of others at its address;
	//   - a token that matched an active credential in the last minute skips the limit.
	// A unit is taken before the lookup and returned on success, so parallel failures cannot exceed
	// the limit.
	token, wellFormed := credential.BearerToken(r)
	if !wellFormed {
		s.fail(w, ex, failure(CodeUnauthenticated, "malformed_token"))
		return
	}
	tokenHash := credential.Hash(token)
	if failed, found := s.failedTokens.Get(tokenHash); found {
		ex.credentialID, ex.tenantID = failed.credentialID, failed.tenantID
		s.fail(w, ex, failure(CodeUnauthenticated, "repeated_failure"))
		return
	}
	exempt := s.recentTokens.Has(tokenHash)
	if !exempt {
		if ok, wait := s.authLimit.Take(address, 1); !ok {
			s.fail(w, ex, rateLimited("failed_auth_limit", wait))
			return
		}
	}

	// 4. The credential, found by hash without a lock.
	found, err := s.store.FindCredential(ctx, tokenHash)
	if err != nil {
		// A client that hung up during the lookup keeps its charge, so hanging up cannot be used to
		// make lookups without limit. A database failure is returned.
		if r.Context().Err() != nil {
			s.fail(w, ex, failure(CodeUnavailable, "client_closed"))
			return
		}
		if !exempt {
			s.authLimit.Give(address, 1)
		}
		ex.dbError = database.Describe(err)
		s.fail(w, ex, failure(CodeUnavailable, "database"))
		return
	}
	refusal := "unknown_credential"
	if found != nil {
		ex.credentialID, ex.tenantID = found.ID, found.TenantID
		refusal = found.Refusal()
	}
	if refusal != "" {
		// A failure always counts once, even for a token that was exempt until its credential was
		// revoked or expired. It then loses the exemption and is remembered as failed.
		s.recentTokens.Remove(tokenHash)
		s.failedTokens.Add(tokenHash, failedLookup{refusal, ex.credentialID, ex.tenantID})
		if exempt {
			s.authLimit.Charge(address, 1)
		}
		s.fail(w, ex, failure(CodeUnauthenticated, refusal))
		return
	}
	if !exempt {
		s.authLimit.Give(address, 1)
	}
	s.recentTokens.Add(tokenHash, struct{}{})

	// One organization may hold only some of the slots, or it could keep out every other by sending headers
	// and withholding bodies. Checked before the body is read, by the verified organization.
	if !s.organizationSlots.Start(found.TenantID) {
		s.fail(w, ex, rateLimited("organization_concurrency", time.Second))
		return
	}
	defer s.organizationSlots.Done(found.TenantID)

	// 5 to 8: the Ingester. Reading the body is bounded by the request's deadline as well as its
	// length. If the Ingester refuses before reading all of it, the connection is closed, not drained.
	if deadline, ok := ctx.Deadline(); ok {
		_ = http.NewResponseController(w).SetReadDeadline(deadline)
	}
	body := &countingReader{reader: http.MaxBytesReader(w, r.Body, r.ContentLength)}
	result, err := s.ingester.Ingest(ctx, IngestRequest{
		RequestID:     ex.requestID,
		Credential:    *found,
		TokenHash:     tokenHash,
		ReceivedAt:    start,
		Body:          body,
		ContentLength: r.ContentLength,
	})
	ex.bodyUnread = body.read < r.ContentLength
	var gatewayErr *Error
	switch {
	case err == nil:
		s.respond(w, ex, http.StatusOK, result)
	case errors.As(err, &gatewayErr):
		if gatewayErr.Code == CodeUnauthenticated {
			// Revoked or expired since the lookup, found under the credential's lock: it fails like any
			// other refused token from now on.
			s.recentTokens.Remove(tokenHash)
			s.failedTokens.Add(tokenHash, failedLookup{gatewayErr.Cause, ex.credentialID, ex.tenantID})
		}
		s.fail(w, ex, gatewayErr)
	case r.Context().Err() != nil:
		// The client hung up while its request ran, which cancels the database work. Not an outage.
		s.fail(w, ex, failure(CodeUnavailable, "client_closed"))
	case errors.Is(err, database.ErrUnavailable), errors.Is(err, context.DeadlineExceeded):
		ex.dbError = database.Describe(err)
		s.fail(w, ex, failure(CodeUnavailable, "database"))
	default:
		s.fail(w, ex, failure(CodeInternal, "ingest"))
	}
}

// countingReader counts the bytes read through it.
type countingReader struct {
	reader io.Reader
	read   int64
}

func (c *countingReader) Read(p []byte) (int, error) {
	n, err := c.reader.Read(p)
	c.read += int64(n)
	return n, err
}

func (s *Server) fail(w http.ResponseWriter, ex *exchange, e *Error) {
	definition := definitions[e.Code]
	ex.code, ex.cause = e.Code, e.Cause
	if e.RetryAfter > 0 {
		w.Header().Set("Retry-After", strconv.Itoa(ratelimit.RetryAfterSeconds(e.RetryAfter)))
	}
	if e.Allow != "" {
		w.Header().Set("Allow", e.Allow)
	}
	message := definition.message
	if e.Message != "" {
		message = e.Message
	}
	s.respond(w, ex, definition.status, envelope{Error: envelopeError{
		Code:      e.Code,
		Message:   message,
		RequestID: ex.requestID,
	}})
}

func (s *Server) respond(w http.ResponseWriter, ex *exchange, status int, body any) {
	encoded, err := json.Marshal(body)
	if err != nil {
		status, ex.code, ex.cause = http.StatusInternalServerError, CodeInternal, "encode"
		encoded, _ = json.Marshal(envelope{Error: envelopeError{
			Code: CodeInternal, Message: definitions[CodeInternal].message, RequestID: ex.requestID,
		}})
	}
	header := w.Header()
	header.Set("Content-Type", "application/json; charset=utf-8")
	header.Set("Content-Length", strconv.Itoa(len(encoded)))
	header.Set("Cache-Control", "no-store")
	header.Set("X-Content-Type-Options", "nosniff")
	// A body that was never read is never read afterwards. net/http would otherwise wait for and read
	// up to 256 KiB of it when the handler returns. An expired read deadline makes that read fail at
	// once, and the connection is closed instead of reused.
	if ex.bodyUnread {
		header.Set("Connection", "close")
		_ = http.NewResponseController(w).SetReadDeadline(time.Now())
	}
	ex.status = status
	w.WriteHeader(status)
	_, _ = w.Write(encoded)
}

// logExchange writes one line per request, and counts it if it was for the ingestion route. It never logs headers, the path as sent, the body or the
// token; the route is one of a fixed set.
func (s *Server) logExchange(r *http.Request, ex *exchange, start time.Time) {
	if ex.route == IngestPath {
		s.metrics.record(ex, s.now().Sub(start))
	}
	level := slog.LevelInfo
	if ex.route == "/health/live" || ex.route == "/health/ready" {
		level = slog.LevelDebug
	}
	attrs := []slog.Attr{
		slog.String("request_id", ex.requestID),
		slog.String("http_method", methodLabel(r.Method)),
		slog.String("http_route", ex.route),
		slog.Int("http_status", ex.status),
		slog.Int64("duration_ms", s.now().Sub(start).Milliseconds()),
	}
	if ex.code != "" {
		attrs = append(attrs, slog.String("error_code", string(ex.code)))
	}
	if ex.cause != "" {
		attrs = append(attrs, slog.String("cause_code", ex.cause))
	}
	if ex.dbError != "" {
		attrs = append(attrs, slog.String("db_error", ex.dbError))
	}
	if ex.credentialID != "" {
		attrs = append(attrs, slog.String("credential_id", ex.credentialID), slog.String("tenant_id", ex.tenantID))
	}
	s.log.LogAttrs(context.Background(), level, "request completed", attrs...)
}

func methodLabel(method string) string {
	switch method {
	case http.MethodGet, http.MethodHead, http.MethodPost, http.MethodPut, http.MethodPatch,
		http.MethodDelete, http.MethodOptions:
		return method
	default:
		return "other"
	}
}
