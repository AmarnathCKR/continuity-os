package credential

import (
	"net/http"
	"strings"
	"testing"
)

// A made-up token, never issued, built at run time so secret scanners do not flag the source. Its hash
// was computed separately with Node's crypto.createHash, as the control API stores it.
var exampleToken = Prefix + strings.Repeat("A", 43)

const exampleHash = "db27921e0f0d306a99e3fbf30229c53e02a1f5ddacb4316be088958ca021a967"

func TestHashMatchesTheControlAPI(t *testing.T) {
	if got := Hash(exampleToken); got != exampleHash {
		t.Fatalf("got %s", got)
	}
}

func TestIsWellFormed(t *testing.T) {
	valid := Prefix + strings.Repeat("aZ09_-", 7) + "x"
	cases := map[string]bool{
		valid:                               true,
		exampleToken:                        true,
		valid[:len(valid)-1]:                false, // 42 characters
		valid + "x":                         false, // 44 characters
		strings.Replace(valid, "_", "+", 1): false, // standard base64, not base64url
		strings.Replace(valid, "-", "=", 1): false, // padding
		strings.Replace(valid, "a", "é", 1): false,
		"COS_AGENT_" + valid[len(Prefix):]:  false,
		"cos_user_" + valid[len(Prefix)-1:]: false,
		"":                                  false,
		"eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ4In0.c2ln": false, // an access token
	}
	for token, want := range cases {
		if got := IsWellFormed(token); got != want {
			t.Errorf("%q: got %v want %v", token, got, want)
		}
	}
}

func TestBearerToken(t *testing.T) {
	cases := []struct {
		name    string
		headers []string
		ok      bool
	}{
		{"bearer", []string{"Bearer " + exampleToken}, true},
		{"scheme in any case", []string{"bearer " + exampleToken}, true},
		{"missing", nil, false},
		{"two headers", []string{"Bearer " + exampleToken, "Bearer " + exampleToken}, false},
		{"two spaces", []string{"Bearer  " + exampleToken}, false},
		{"trailing space", []string{"Bearer " + exampleToken + " "}, false},
		{"basic", []string{"Basic " + exampleToken}, false},
		{"no scheme", []string{exampleToken}, false},
		{"user access token", []string{"Bearer eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ4In0.c2ln"}, false},
	}
	for _, c := range cases {
		r, _ := http.NewRequest(http.MethodPost, "/", nil)
		for _, h := range c.headers {
			r.Header.Add("Authorization", h)
		}
		token, ok := BearerToken(r)
		if ok != c.ok || (ok && token != exampleToken) {
			t.Errorf("%s: got %q, %v", c.name, token, ok)
		}
	}
}

func TestRefusal(t *testing.T) {
	cases := map[string]Credential{
		"":                   {CanWrite: true},
		"credential_revoked": {CanWrite: true, Revoked: true, Expired: true},
		"credential_expired": {CanWrite: true, Expired: true},
		"credential_scope":   {},
	}
	for want, c := range cases {
		if got := c.Refusal(); got != want {
			t.Errorf("%+v: got %q want %q", c, got, want)
		}
	}
}
