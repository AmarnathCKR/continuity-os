package gateway

import (
	"crypto/rand"
	"fmt"
	"mime"
	"net"
	"net/http"
	"regexp"
	"strings"
)

const requestIDHeader = "X-Request-ID"

var uuidPattern = regexp.MustCompile(`^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$`)

// requestID keeps a client's X-Request-ID only if it is a UUID, as the control API does.
func requestID(r *http.Request) string {
	if values := r.Header.Values(requestIDHeader); len(values) == 1 && uuidPattern.MatchString(values[0]) {
		return strings.ToLower(values[0])
	}
	return newUUID()
}

// newUUID returns a random version 4 UUID.
func newUUID() string {
	var b [16]byte
	_, _ = rand.Read(b[:]) // Never fails (crypto/rand).
	b[6] = b[6]&0x0f | 0x40
	b[8] = b[8]&0x3f | 0x80
	return fmt.Sprintf("%x-%x-%x-%x-%x", b[0:4], b[4:6], b[6:8], b[8:10], b[10:16])
}

// addressKey is the per-address limit's key: the socket address, never X-Forwarded-For (ADR-0007,
// section 3). An IPv6 client usually controls a whole /64, so that is one key. Every address in
// 127.0.0.0/8 is this machine, so they are one key too: a local process cannot multiply its limits by
// binding 127.0.0.2, 127.0.0.3 and so on.
func addressKey(remoteAddr string) string {
	host, _, err := net.SplitHostPort(remoteAddr)
	if err != nil {
		host = remoteAddr
	}
	ip := net.ParseIP(host)
	switch {
	case ip == nil:
		return host
	case ip.To4() != nil && ip.To4()[0] == 127:
		return "127.0.0.0/8"
	case ip.To4() != nil:
		return ip.To4().String()
	default:
		return ip.Mask(net.CIDRMask(64, 128)).String() + "/64"
	}
}

// checkHeaders applies the content-type, content-encoding and Content-Length checks. Nothing here
// reads the body.
func checkHeaders(r *http.Request, maxBytes int64) *Error {
	contentType := r.Header.Values("Content-Type")
	if len(contentType) != 1 {
		return failure(CodeUnsupportedMediaType, "content_type")
	}
	mediaType, params, err := mime.ParseMediaType(contentType[0])
	if err != nil || mediaType != "application/json" {
		return failure(CodeUnsupportedMediaType, "content_type")
	}
	for name, value := range params {
		if name != "charset" || !strings.EqualFold(value, "utf-8") {
			return failure(CodeUnsupportedMediaType, "content_type")
		}
	}
	for _, header := range r.Header.Values("Content-Encoding") {
		for coding := range strings.SplitSeq(header, ",") {
			if !strings.EqualFold(strings.TrimSpace(coding), "identity") {
				return failure(CodeUnsupportedMediaType, "content_encoding")
			}
		}
	}
	// Go reports a request without a body length as ContentLength 0 or -1, so the header itself is
	// checked. A chunked request has none.
	if len(r.Header.Values("Content-Length")) == 0 || r.ContentLength < 0 || len(r.TransferEncoding) > 0 {
		return failure(CodeLengthRequired, "no_content_length")
	}
	if r.ContentLength > maxBytes {
		return failure(CodePayloadTooLarge, "content_length")
	}
	return nil
}
