// Package settings reads a Go program's settings from its environment. A program reads only its own setting names,
// and refuses to start when another process's credentials are in its environment (ADR-0008, section 5).
package settings

import (
	"encoding/json"
	"net"
	"net/url"
	"regexp"
	"slices"
	"strconv"
	"strings"
)

// Names reads a program's settings file: a JSON array of the names it reads.
func Names(file []byte) []string {
	var keys []string
	if err := json.Unmarshal(file, &keys); err != nil {
		panic("settings: a settings file is not a JSON array of strings: " + err.Error())
	}
	return keys
}

// secrets lists every credential in .env, and the PG* variables pgx would read in place of anything a URL
// leaves out. Each program may read its own database URL, and refuses to start with any of the others: it
// was started with more than it needs (ADR-0008, section 5).
var secrets = []string{
	"DATABASE_URL", "DATABASE_MIGRATOR_URL", "INGEST_DATABASE_URL", "RELAY_DATABASE_URL",
	"WORKER_DATABASE_URL", "EVALUATOR_DATABASE_URL", "POSTGRES_PASSWORD", "MIGRATOR_DB_PASSWORD",
	"APP_DB_PASSWORD",
	// The bootstrap's copies of the programs' own passwords: they read theirs only inside their URL.
	"INGEST_DB_PASSWORD", "RELAY_DB_PASSWORD", "WORKER_DB_PASSWORD", "EVALUATOR_DB_PASSWORD",
	"KEYCLOAK_DB_PASSWORD", "KEYCLOAK_ADMIN_PASSWORD", "OIDC_CLIENT_SECRET",
	"SESSION_ENCRYPTION_KEY", "CURSOR_SIGNING_KEY", "DEV_USER_PASSWORD", "OBJECT_STORAGE_ACCESS_KEY",
	"OBJECT_STORAGE_SECRET_KEY", "SAMPLE_COMMERCE_AGENT_TOKEN",
	"PGHOST", "PGPORT", "PGDATABASE", "PGUSER", "PGPASSWORD", "PGPASSFILE", "PGAPPNAME",
	"PGCONNECT_TIMEOUT", "PGSSLMODE", "PGSSLKEY", "PGSSLCERT", "PGSSLCERTMODE", "PGSSLSNI",
	"PGSSLROOTCERT", "PGSSLPASSWORD", "PGSSLNEGOTIATION", "PGTARGETSESSIONATTRS", "PGSERVICE",
	"PGSERVICEFILE", "PGTZ", "PGOPTIONS", "PGMINPROTOCOLVERSION", "PGMAXPROTOCOLVERSION",
	"PGCHANNELBINDING", "PGREQUIREAUTH",
}

// AllSecretsBut lists the settings that must not reach the program whose own database URL is named own.
func AllSecretsBut(own string) []string {
	return slices.DeleteFunc(slices.Clone(secrets), func(name string) bool { return name == own })
}

// Error names the settings at fault, never their values, which may hold passwords.
type Error struct {
	// The Makefile target that starts the program.
	Command   string
	Invalid   []string
	Forbidden []string
	// What is wrong with a setting, and what to change, where the name alone does not say it.
	Explained []string
}

func (e *Error) Error() string {
	var parts []string
	if len(e.Forbidden) > 0 {
		parts = append(parts, "settings meant for other processes are in the environment: "+
			strings.Join(e.Forbidden, ", ")+". Start it with `make "+e.Command+"`, which passes only its own settings")
	}
	if len(e.Invalid) > 0 {
		parts = append(parts, "missing or invalid settings: "+strings.Join(e.Invalid, ", "))
	}
	return strings.Join(append(parts, e.Explained...), "; ")
}

// Reader reads settings and collects what is wrong with them, so that Err can name every problem at once. A method
// that finds a setting missing or invalid records its name; the value it returns must then not be used.
type Reader struct {
	lookup func(string) (string, bool)
	err    *Error
}

// NewReader reads through lookup, which is os.LookupEnv outside tests, after recording any forbidden setting that is
// present. command is the Makefile target that starts the program.
func NewReader(lookup func(string) (string, bool), command string, forbidden []string) Reader {
	r := Reader{lookup: lookup, err: &Error{Command: command}}
	for _, name := range forbidden {
		if _, present := lookup(name); present {
			r.err.Forbidden = append(r.err.Forbidden, name)
		}
	}
	return r
}

// Err returns an *Error naming everything recorded so far, or nil.
func (r Reader) Err() error {
	if len(r.err.Invalid) == 0 && len(r.err.Forbidden) == 0 && len(r.err.Explained) == 0 {
		return nil
	}
	return r.err
}

func (r Reader) get(name string) (string, bool) {
	value, ok := r.lookup(name)
	if !ok || value == "" {
		r.Invalid(name)
		return "", false
	}
	return value, true
}

// Invalid records a setting as invalid, for rules that no other method covers.
func (r Reader) Invalid(name string) {
	r.err.Invalid = append(r.err.Invalid, name)
}

// Explain records a problem in words. They must not quote a secret.
func (r Reader) Explain(problem string) {
	r.err.Explained = append(r.err.Explained, problem)
}

// Text accepts any value of at most maxLength bytes.
func (r Reader) Text(name string, maxLength int) string {
	value, ok := r.get(name)
	if ok && len(value) > maxLength {
		r.Invalid(name)
	}
	return value
}

// OneOf accepts the allowed values only.
func (r Reader) OneOf(name string, allowed ...string) string {
	value, ok := r.get(name)
	if ok && !slices.Contains(allowed, value) {
		r.Invalid(name)
	}
	return value
}

// Integer accepts a whole number from minimum to maximum.
func (r Reader) Integer(name string, minimum, maximum int) int {
	value, ok := r.get(name)
	if !ok {
		return 0
	}
	n, err := strconv.Atoi(value)
	if err != nil || n < minimum || n > maximum {
		r.Invalid(name)
		return 0
	}
	return n
}

// LoopbackHost accepts only loopback addresses. Agent tokens are bearer tokens and the gateway serves
// plain HTTP, so it must not listen where other machines can reach it (ADR-0008, section 2).
func (r Reader) LoopbackHost(name string) string {
	value, ok := r.get(name)
	if !ok {
		return ""
	}
	if value == "localhost" {
		return value
	}
	ip := net.ParseIP(value)
	if ip == nil || !ip.IsLoopback() {
		r.Invalid(name)
	}
	return value
}

// PostgresURL accepts a PostgreSQL URL that names a host.
func (r Reader) PostgresURL(name string) string {
	value, ok := r.get(name)
	if !ok {
		return ""
	}
	parsed, err := url.Parse(value)
	if err != nil || (parsed.Scheme != "postgres" && parsed.Scheme != "postgresql") || parsed.Host == "" {
		r.Invalid(name)
	}
	return value
}

// KafkaName is what Kafka allows in a topic name, and is enough for a client ID.
var KafkaName = regexp.MustCompile(`^[A-Za-z0-9._-]{1,249}$`)

// Matching accepts a value that pattern matches.
func (r Reader) Matching(name string, pattern *regexp.Regexp) string {
	value, ok := r.get(name)
	if ok && !pattern.MatchString(value) {
		r.Invalid(name)
	}
	return value
}

// LoopbackBrokers accepts only brokers on this machine. The local broker has no authentication or encryption,
// and messages hold every organization's event attributes.
func (r Reader) LoopbackBrokers(name string) []string {
	value, ok := r.get(name)
	if !ok {
		return nil
	}
	brokers := strings.Split(value, ",")
	for _, broker := range brokers {
		host, port, err := net.SplitHostPort(broker)
		number, portErr := strconv.Atoi(port)
		ip := net.ParseIP(host)
		if err != nil || portErr != nil || number < 1 || number > 65_535 ||
			host != "localhost" && (ip == nil || !ip.IsLoopback()) {
			r.Invalid(name)
			return nil
		}
	}
	return brokers
}
