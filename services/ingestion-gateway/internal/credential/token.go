// Package credential reads agent tokens from requests (ADR-0008, sections 1 and 2).
package credential

import (
	"crypto/sha256"
	"encoding/hex"
	"net/http"
	"strings"
)

// Prefix starts every agent token, so secret scanners can find leaked ones.
const Prefix = "cos_agent_"

// tokenLength is the prefix and 43 base64url characters: 32 random bytes without padding.
const tokenLength = len(Prefix) + 43

// BearerToken returns the agent token in the request's Authorization header, and whether it has the
// exact agent-token format. Anything else, including a user's access token, is not one.
func BearerToken(r *http.Request) (string, bool) {
	values := r.Header.Values("Authorization")
	if len(values) != 1 {
		return "", false
	}
	scheme, token, found := strings.Cut(values[0], " ")
	if !found || !strings.EqualFold(scheme, "Bearer") || !IsWellFormed(token) {
		return "", false
	}
	return token, true
}

// IsWellFormed reports whether token is the prefix followed by exactly 43 base64url characters.
func IsWellFormed(token string) bool {
	if len(token) != tokenLength || !strings.HasPrefix(token, Prefix) {
		return false
	}
	for _, c := range []byte(token[len(Prefix):]) {
		if !isBase64URL(c) {
			return false
		}
	}
	return true
}

func isBase64URL(c byte) bool {
	return c >= 'A' && c <= 'Z' || c >= 'a' && c <= 'z' || c >= '0' && c <= '9' || c == '-' || c == '_'
}

// Hash is the stored form of a token: lowercase hex SHA-256 of the whole token, prefix included, as
// the control API computes it.
func Hash(token string) string {
	sum := sha256.Sum256([]byte(token))
	return hex.EncodeToString(sum[:])
}

// Credential is what the gateway may read of an agent credential.
type Credential struct {
	ID            string
	TenantID      string
	EnvironmentID string
	// Empty when the credential is not limited to one service.
	ServiceID string
	Revoked   bool
	// Whether its scopes include events:write.
	CanWrite bool
	// Whether it had expired by the database's clock when it was read.
	Expired bool
}

// Refusal is why a found credential cannot be used, for the log. Empty means it can be.
func (c Credential) Refusal() string {
	switch {
	case c.Revoked:
		return "credential_revoked"
	case c.Expired:
		return "credential_expired"
	case !c.CanWrite:
		return "credential_scope"
	default:
		return ""
	}
}
