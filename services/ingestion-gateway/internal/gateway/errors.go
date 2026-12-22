package gateway

import (
	"net/http"
	"time"
)

// Code is a public error code. Add new ones; never rename or reuse one.
type Code string

// Whole-request error codes (ADR-0007, section 3), plus those every HTTP service needs.
const (
	CodeInvalidRequest       Code = "INVALID_REQUEST"
	CodeUnauthenticated      Code = "UNAUTHENTICATED"
	CodeScopeInactive        Code = "SCOPE_INACTIVE"
	CodeNotFound             Code = "NOT_FOUND"
	CodeMethodNotAllowed     Code = "METHOD_NOT_ALLOWED"
	CodeLengthRequired       Code = "LENGTH_REQUIRED"
	CodePayloadTooLarge      Code = "PAYLOAD_TOO_LARGE"
	CodeUnsupportedMediaType Code = "UNSUPPORTED_MEDIA_TYPE"
	CodeRateLimited          Code = "RATE_LIMITED"
	CodeInternal             Code = "INTERNAL_ERROR"
	CodeUnavailable          Code = "UNAVAILABLE"
)

var definitions = map[Code]struct {
	status  int
	message string
}{
	CodeInvalidRequest:       {http.StatusBadRequest, "The request body is not a valid ingestion request."},
	CodeUnauthenticated:      {http.StatusUnauthorized, "A valid agent token is required."},
	CodeScopeInactive:        {http.StatusForbidden, "The credential's project, system or environment is not active."},
	CodeNotFound:             {http.StatusNotFound, "The requested resource was not found."},
	CodeMethodNotAllowed:     {http.StatusMethodNotAllowed, "This method is not allowed here."},
	CodeLengthRequired:       {http.StatusLengthRequired, "The request must have a Content-Length header."},
	CodePayloadTooLarge:      {http.StatusRequestEntityTooLarge, "The request body is too large."},
	CodeUnsupportedMediaType: {http.StatusUnsupportedMediaType, "The request must be application/json without a content encoding."},
	CodeRateLimited:          {http.StatusTooManyRequests, "Too many requests. Retry after the time in Retry-After."},
	CodeInternal:             {http.StatusInternalServerError, "An unexpected error occurred."},
	CodeUnavailable:          {http.StatusServiceUnavailable, "The service is temporarily unavailable. Nothing was accepted; retry."},
}

// Error is a whole-request failure. Cause is a low-cardinality reason for the log only.
type Error struct {
	Code       Code
	Cause      string
	RetryAfter time.Duration
	// Allow lists the methods for a 405.
	Allow string
	// Replaces the code's message. Only fixed text: never anything from the request.
	Message string
}

func (e *Error) Error() string {
	return string(e.Code) + ": " + e.Cause
}

func failure(code Code, cause string) *Error {
	return &Error{Code: code, Cause: cause}
}

func rateLimited(cause string, wait time.Duration) *Error {
	return &Error{Code: CodeRateLimited, Cause: cause, RetryAfter: wait}
}

// envelope is the error body every ContinuityOS service returns.
type envelope struct {
	Error envelopeError `json:"error"`
}

type envelopeError struct {
	Code      Code   `json:"code"`
	Message   string `json:"message"`
	RequestID string `json:"requestId"`
}
