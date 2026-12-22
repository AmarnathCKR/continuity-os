// Package ingest runs steps 5 to 8 of ADR-0007, section 3, for an authenticated request: the credential,
// organization and gateway limits, reading the body, validation, the write transaction and the response.
package ingest

import (
	"context"
	"errors"
	"io"
	"os"
	"time"

	"github.com/AmarnathCKR/continuity-os/services/ingestion-gateway/internal/config"
	"github.com/AmarnathCKR/continuity-os/services/ingestion-gateway/internal/credential"
	"github.com/AmarnathCKR/continuity-os/services/ingestion-gateway/internal/database"
	"github.com/AmarnathCKR/continuity-os/services/ingestion-gateway/internal/envelope"
	"github.com/AmarnathCKR/continuity-os/services/ingestion-gateway/internal/gateway"
	"github.com/AmarnathCKR/continuity-os/services/ingestion-gateway/internal/ratelimit"
	"go.opentelemetry.io/otel/metric"
)

// Store is the database access ingestion needs.
type Store interface {
	LoadScope(ctx context.Context, c credential.Credential) (database.Scope, error)
	Write(ctx context.Context, b database.Batch) ([]database.Stored, error)
}

// Options configures an Ingester.
type Options struct {
	Config config.Config
	Store  Store
	// Records the gateway's metrics. A no-op provider records nothing.
	Meter metric.Meter
	// time.Now outside tests.
	Now func() time.Time
}

// Ingester implements gateway.Ingester.
type Ingester struct {
	cfg     config.Config
	store   Store
	metrics *metrics
	// Keyed only by verified IDs: the credential's, and its organization's (ADR-0008, section 3).
	credentialEvents   *ratelimit.Limiter
	credentialBytes    *ratelimit.Limiter
	organizationEvents *ratelimit.Limiter
	organizationBytes  *ratelimit.Limiter
	gatewayBytes       *ratelimit.FairShare
}

// New returns an Ingester.
func New(opts Options) (*Ingester, error) {
	now := opts.Now
	if now == nil {
		now = time.Now
	}
	m, err := newMetrics(opts.Meter)
	if err != nil {
		return nil, err
	}
	c := opts.Config
	return &Ingester{
		cfg:                c,
		store:              opts.Store,
		metrics:            m,
		credentialEvents:   ratelimit.New(c.CredentialEventsPerMinute, ratelimit.MaxKeys, now),
		credentialBytes:    ratelimit.New(c.CredentialBytesPerMinute, ratelimit.MaxKeys, now),
		organizationEvents: ratelimit.New(c.OrganizationEventsPerMinute, ratelimit.MaxKeys, now),
		organizationBytes:  ratelimit.New(c.OrganizationBytesPerMinute, ratelimit.MaxKeys, now),
		gatewayBytes:       ratelimit.NewFairShare(c.GatewayBytesPerMinute, ratelimit.MaxKeys, now),
	}, nil
}

// Response is the 200 body (ADR-0006, section 8).
type Response struct {
	RequestID  string `json:"requestId"`
	Accepted   int    `json:"accepted"`
	Duplicates int    `json:"duplicates"`
	Rejected   int    `json:"rejected"`
	Items      []Item `json:"items"`
}

// Item is one event's outcome. EventID and Path come from the producer's event and reach the client
// only through JSON encoding; they are never logged.
type Item struct {
	Index    int     `json:"index"`
	EventID  *string `json:"eventId,omitempty"`
	Status   string  `json:"status"`
	RecordID string  `json:"recordId,omitempty"`
	Code     string  `json:"code,omitempty"`
	Path     *string `json:"path,omitempty"`
}

// Ingest handles one authenticated request.
func (g *Ingester) Ingest(ctx context.Context, r gateway.IngestRequest) (any, error) {
	c := r.Credential

	// 5. Limits, keyed only by verified IDs. The events are counted once the body is parsed, so a request
	// is refused now if either event bucket is already empty. Bytes are counted from Content-Length.
	for _, limit := range []struct {
		name    string
		limiter *ratelimit.Limiter
		key     string
	}{
		{"credential_events", g.credentialEvents, c.ID},
		{"organization_events", g.organizationEvents, c.TenantID},
	} {
		if ok, wait := limit.limiter.Check(limit.key, 1); !ok {
			return nil, refused(limit.name, wait)
		}
	}
	if err := g.takeBytes(c, float64(r.ContentLength)); err != nil {
		return nil, err
	}

	// Then the body, through a reader capped at its declared length and bound to the request's deadline.
	// The bytes stay counted whatever happens next: they were sent.
	body := make([]byte, r.ContentLength)
	if _, err := io.ReadFull(r.Body, body); err != nil {
		if ctx.Err() != nil || errors.Is(err, os.ErrDeadlineExceeded) {
			return nil, &gateway.Error{Code: gateway.CodeUnavailable, Cause: "body_timeout"}
		}
		return nil, &gateway.Error{Code: gateway.CodeInvalidRequest, Cause: "short_body",
			Message: "The request body is shorter than its Content-Length."}
	}

	scope, err := g.store.LoadScope(ctx, c)
	if errors.Is(err, database.ErrScopeInactive) {
		return nil, &gateway.Error{Code: gateway.CodeScopeInactive, Cause: "scope_inactive"}
	}
	if err != nil {
		return nil, err
	}

	// 6. Validation: CPU only, with no transaction open.
	results, err := envelope.ValidateRequest(body, envelope.Input{
		Scope: envelope.Scope{
			TenantID: c.TenantID, ProjectID: scope.ProjectID, SystemID: scope.SystemID,
			EnvironmentID: c.EnvironmentID, ServiceID: c.ServiceID, LinkedServiceIDs: scope.LinkedServiceIDs,
		},
		ReceivedAt: r.ReceivedAt,
		Limits: envelope.Limits{
			MaxEventBytes:           g.cfg.MaxEventBytes,
			MaxBatchEvents:          g.cfg.MaxBatchEvents,
			MaxBatchBytes:           int(g.cfg.MaxBatchBytes),
			AllowedClockSkewSeconds: g.cfg.AllowedClockSkewSeconds,
		},
	})
	body = nil
	var requestErr *envelope.RequestError
	switch {
	case errors.As(err, &requestErr):
		code := gateway.CodeInvalidRequest
		if requestErr.Status == 413 {
			code = gateway.CodePayloadTooLarge
		}
		// The validator's messages are fixed text, never taken from the body.
		return nil, &gateway.Error{Code: code, Cause: "invalid_body", Message: requestErr.Message}
	case err != nil:
		return nil, &gateway.Error{Code: gateway.CodeInternal, Cause: "validation_input"}
	}

	// Every submitted event counts, whether accepted, duplicate or rejected.
	if err := g.takeEvents(c, float64(len(results))); err != nil {
		return nil, err
	}

	// 7. The write transaction, for the valid events only.
	var rows []database.EventRow
	var positions []int
	for i, result := range results {
		if result.Status != envelope.Valid {
			continue
		}
		e := result.Event
		rows = append(rows, database.EventRow{
			ServiceID: e.ServiceID, EventID: e.ID, Source: e.Source, Type: e.Type, EventTime: e.Time,
			ClockSkew: e.ClockSkew, CorrelationID: e.CorrelationID, CausationID: e.CausationID,
			Traceparent: e.Traceparent, Sequence: e.Sequence, ContentHash: e.ContentHash,
			Attributes: e.Attributes, Data: e.Data,
		})
		positions = append(positions, i)
		// Only the stored forms are kept until the write.
		e.Canonical = nil
	}
	var stored []database.Stored
	if len(rows) > 0 {
		stored, err = g.store.Write(ctx, database.Batch{
			TokenHash: r.TokenHash, Credential: c, Scope: scope, ReceivedAt: r.ReceivedAt, Events: rows,
		})
		var refused *database.CredentialRefusedError
		switch {
		case errors.As(err, &refused):
			return nil, &gateway.Error{Code: gateway.CodeUnauthenticated, Cause: refused.Refusal}
		case errors.Is(err, database.ErrScopeInactive):
			return nil, &gateway.Error{Code: gateway.CodeScopeInactive, Cause: "scope_inactive"}
		case err != nil:
			return nil, err
		}
	}

	// 8. The response, one item per event in request order.
	response := buildResponse(r.RequestID, results, positions, stored)
	g.metrics.record(ctx, results, response)
	return response, nil
}

// buildResponse merges validation and storage outcomes. A repeat within the request takes the outcome of
// its first: a duplicate of the record it was stored as, or the same rejection.
func buildResponse(requestID string, results []envelope.Result, positions []int, stored []database.Stored) Response {
	items := make([]Item, len(results))
	response := Response{RequestID: requestID, Items: items}
	storedAt := make(map[int]database.Stored, len(positions))
	for j, i := range positions {
		storedAt[i] = stored[j]
	}
	reject := func(i int, eventID *string, code envelope.Code, path string) {
		items[i] = Item{Index: i, EventID: eventID, Status: "rejected", Code: string(code), Path: &path}
	}
	for i, result := range results {
		switch result.Status {
		case envelope.Valid:
			id := result.Event.ID
			switch s := storedAt[i]; s.Status {
			case database.Accepted:
				items[i] = Item{Index: i, EventID: &id, Status: "accepted", RecordID: s.RecordID}
			case database.Duplicate:
				items[i] = Item{Index: i, EventID: &id, Status: "duplicate", RecordID: s.RecordID}
			case database.Conflict:
				reject(i, &id, envelope.EventIDConflict, "/id")
			default:
				reject(i, &id, envelope.UnknownService, "/serviceid")
			}
		case envelope.Duplicate:
			id := result.EventID
			first := items[result.DuplicateOf]
			if first.Status == "rejected" {
				reject(i, &id, envelope.Code(first.Code), *first.Path)
			} else {
				items[i] = Item{Index: i, EventID: &id, Status: "duplicate", RecordID: first.RecordID}
			}
		default:
			var id *string
			if result.HasEventID {
				eventID := result.EventID
				id = &eventID
			}
			reject(i, id, result.Code, result.Path)
		}
		switch items[i].Status {
		case "accepted":
			response.Accepted++
		case "duplicate":
			response.Duplicates++
		default:
			response.Rejected++
		}
	}
	return response
}

// takeBytes takes the request's bytes from the credential, organization and gateway buckets, or none of
// them: a request is refused whole.
func (g *Ingester) takeBytes(c credential.Credential, n float64) error {
	if ok, wait := g.credentialBytes.Take(c.ID, n); !ok {
		return refused("credential_bytes", wait)
	}
	if ok, wait := g.organizationBytes.Take(c.TenantID, n); !ok {
		g.credentialBytes.Give(c.ID, n)
		return refused("organization_bytes", wait)
	}
	if ok, wait := g.gatewayBytes.Take(c.TenantID, n); !ok {
		g.credentialBytes.Give(c.ID, n)
		g.organizationBytes.Give(c.TenantID, n)
		return refused("gateway_bytes", wait)
	}
	return nil
}

// takeEvents takes the request's events from the credential and organization buckets, or neither.
func (g *Ingester) takeEvents(c credential.Credential, n float64) error {
	if ok, wait := g.credentialEvents.Take(c.ID, n); !ok {
		return refused("credential_events", wait)
	}
	if ok, wait := g.organizationEvents.Take(c.TenantID, n); !ok {
		g.credentialEvents.Give(c.ID, n)
		return refused("organization_events", wait)
	}
	return nil
}

// refused is a 429. Its cause, the limit's name, reaches the log and the request metric.
func refused(limit string, wait time.Duration) *gateway.Error {
	return &gateway.Error{Code: gateway.CodeRateLimited, Cause: limit, RetryAfter: max(wait, time.Second)}
}
