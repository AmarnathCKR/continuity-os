package config

import (
	"bufio"
	"errors"
	"os"
	"regexp"
	"slices"
	"strings"
	"testing"
	"time"
)

func validEnv() map[string]string {
	return map[string]string{
		"APP_ENV":     "local",
		"APP_VERSION": "0.1.0",
		"LOG_LEVEL":   "info",
		"INGEST_HOST": "127.0.0.1",
		"INGEST_PORT": "8090",
		"INGEST_DATABASE_URL": "postgresql://continuityos_ingest:" + "pw-not-real" +
			"@localhost:5432/continuityos",
		"INGEST_DB_POOL_MAX":                        "10",
		"INGEST_REQUEST_TIMEOUT_MS":                 "5000",
		"INGEST_MAX_BATCH_BYTES":                    "1048576",
		"INGEST_REQUESTS_PER_ADDRESS_PER_MINUTE":    "600",
		"INGEST_FAILED_AUTH_PER_ADDRESS_PER_MINUTE": "60",
		"INGEST_MAX_CONCURRENT_REQUESTS":            "64",
		"INGEST_MAX_EVENT_BYTES":                    "262144",
		"INGEST_MAX_BATCH_EVENTS":                   "100",
		"INGEST_ALLOWED_CLOCK_SKEW_SECONDS":         "300",
		"INGEST_RATE_LIMIT_PER_MINUTE":              "600",
		"INGEST_BYTES_PER_MINUTE":                   "16777216",
		"TENANT_INGEST_RATE_PER_MINUTE":             "1800",
		"TENANT_INGEST_BYTES_PER_MINUTE":            "33554432",
		"INGEST_GLOBAL_BYTES_PER_MINUTE":            "67108864",
	}
}

func lookupIn(env map[string]string) func(string) (string, bool) {
	return func(name string) (string, bool) {
		value, ok := env[name]
		return value, ok
	}
}

func TestLoadReadsEverySetting(t *testing.T) {
	cfg, err := Load(lookupIn(validEnv()))
	if err != nil {
		t.Fatal(err)
	}
	want := Config{
		AppEnv: "local", AppVersion: "0.1.0", LogLevel: "info",
		Host: "127.0.0.1", Port: 8090, DatabaseURL: validEnv()["INGEST_DATABASE_URL"], DBPoolMax: 10,
		RequestTimeout: 5 * time.Second, MaxBatchBytes: 1 << 20,
		RequestsPerAddressPerMinute: 600, FailedAuthPerAddressPerMinute: 60, MaxConcurrentRequests: 64,
		MaxEventBytes: 256 << 10, MaxBatchEvents: 100, AllowedClockSkewSeconds: 300,
		CredentialEventsPerMinute: 600, CredentialBytesPerMinute: 16 << 20,
		OrganizationEventsPerMinute: 1800, OrganizationBytesPerMinute: 32 << 20,
		GatewayBytesPerMinute: 64 << 20,
	}
	if cfg != want {
		t.Fatalf("got %#v\nwant %#v", cfg, want)
	}
	if cfg.Address() != "127.0.0.1:8090" {
		t.Fatalf("address %q", cfg.Address())
	}
}

// scripts/go-service.ts passes the names in settings.json and nothing else, so they must be exactly the
// names Load reads.
func TestSettingsFileListsExactlyTheNamesRead(t *testing.T) {
	var read []string
	_, _ = Load(func(name string) (string, bool) {
		if !slices.Contains(Forbidden, name) {
			read = append(read, name)
		}
		return validEnv()[name], true
	})
	if !slices.Equal(read, Keys()) {
		t.Fatalf("Load reads %v\nsettings.json lists %v", read, Keys())
	}
	for _, name := range Keys() {
		if slices.Contains(Forbidden, name) {
			t.Fatalf("%s is both read and forbidden", name)
		}
	}
}

func TestLoadRefusesAnotherProcesssCredentials(t *testing.T) {
	for _, name := range Forbidden {
		t.Run(name, func(t *testing.T) {
			env := validEnv()
			// Present but empty still counts: the process was started with the wrong environment.
			env[name] = ""
			_, err := Load(lookupIn(env))
			var cfgErr *Error
			if !errors.As(err, &cfgErr) || !slices.Equal(cfgErr.Forbidden, []string{name}) {
				t.Fatalf("got %v", err)
			}
			if !strings.Contains(err.Error(), name) {
				t.Fatalf("error does not name %s: %v", name, err)
			}
		})
	}
}

func TestLoadNamesInvalidSettingsWithoutTheirValues(t *testing.T) {
	cases := map[string][]string{
		"APP_ENV":                                {"production", ""},
		"LOG_LEVEL":                              {"verbose"},
		"INGEST_HOST":                            {"0.0.0.0", "192.168.1.10", "example.com", "::"},
		"INGEST_PORT":                            {"0", "65536", "80a"},
		"INGEST_DATABASE_URL":                    {"mysql://u:secret-value@localhost/db", "not a url", "postgresql:///db"},
		"INGEST_DB_POOL_MAX":                     {"0", "101"},
		"INGEST_REQUEST_TIMEOUT_MS":              {"99", "120001"},
		"INGEST_MAX_BATCH_BYTES":                 {"1023", "1048577"},
		"INGEST_REQUESTS_PER_ADDRESS_PER_MINUTE": {"0", "-1"},
		"INGEST_MAX_CONCURRENT_REQUESTS":         {"0", "10001"},
		// At most 1 MiB, and never more than the batch.
		"INGEST_MAX_EVENT_BYTES":            {"1023", "1048577", "1048576x"},
		"INGEST_MAX_BATCH_EVENTS":           {"0", "1001"},
		"INGEST_ALLOWED_CLOCK_SKEW_SECONDS": {"0", "86401"},
		// Each per-minute limit must hold one full request: 100 events, or 1 MiB.
		"INGEST_RATE_LIMIT_PER_MINUTE":   {"0", "99", "1000001"},
		"TENANT_INGEST_RATE_PER_MINUTE":  {"0", "99", "1000001"},
		"INGEST_BYTES_PER_MINUTE":        {"0", "1048575", "17179869185"},
		"TENANT_INGEST_BYTES_PER_MINUTE": {"1048575"},
		"INGEST_GLOBAL_BYTES_PER_MINUTE": {"1048575"},
	}
	for name, values := range cases {
		for _, value := range values {
			env := validEnv()
			env[name] = value
			_, err := Load(lookupIn(env))
			var cfgErr *Error
			if !errors.As(err, &cfgErr) || !slices.Equal(cfgErr.Invalid, []string{name}) {
				t.Errorf("%s=%q: got %v", name, value, err)
				continue
			}
			if value != "" && strings.Contains(err.Error(), value) {
				t.Errorf("%s: the error repeats the value", name)
			}
		}
	}
	for _, name := range Keys() {
		env := validEnv()
		delete(env, name)
		if _, err := Load(lookupIn(env)); err == nil || !strings.Contains(err.Error(), name) {
			t.Errorf("missing %s: got %v", name, err)
		}
	}
}

func TestAnEventCannotBeLargerThanItsBatch(t *testing.T) {
	env := validEnv()
	env["INGEST_MAX_BATCH_BYTES"] = "200000"
	env["INGEST_BYTES_PER_MINUTE"] = "200000"
	_, err := Load(lookupIn(env))
	var cfgErr *Error
	if !errors.As(err, &cfgErr) || !slices.Equal(cfgErr.Invalid, []string{"INGEST_MAX_EVENT_BYTES"}) {
		t.Fatalf("got %v", err)
	}
	env["INGEST_MAX_EVENT_BYTES"] = "200000"
	if _, err := Load(lookupIn(env)); err != nil {
		t.Fatal(err)
	}
}

func TestMemoryBudgetCoversEveryRequestInFlight(t *testing.T) {
	cfg, err := Load(lookupIn(validEnv()))
	if err != nil {
		t.Fatal(err)
	}
	// 64 requests, each 4 MiB retained plus 20 times 256 KiB while validating.
	if got, want := cfg.MemoryBudget(), int64(64*(4<<20+20*256<<10)); got != want {
		t.Fatalf("budget %d, want %d", got, want)
	}
}

func TestLoopbackHostsAreAccepted(t *testing.T) {
	for _, host := range []string{"127.0.0.1", "127.0.0.2", "::1", "localhost"} {
		env := validEnv()
		env["INGEST_HOST"] = host
		if _, err := Load(lookupIn(env)); err != nil {
			t.Errorf("%s: %v", host, err)
		}
	}
}

func TestStringLeavesOutTheDatabaseURL(t *testing.T) {
	cfg, err := Load(lookupIn(validEnv()))
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(cfg.String(), "pw-not-real") {
		t.Fatal("String() shows the database password")
	}
}

// Every credential in .env.example that is not the gateway's own must be refused, so a new secret added
// there cannot reach the gateway unnoticed.
func TestEverySecretInTheEnvTemplateIsForbidden(t *testing.T) {
	file, err := os.Open("../../../../.env.example")
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	secret := regexp.MustCompile(`(PASSWORD|SECRET|_KEY|_TOKEN|DATABASE_URL|MIGRATOR_URL)$`)
	scanner := bufio.NewScanner(file)
	found := 0
	for scanner.Scan() {
		name, _, ok := strings.Cut(scanner.Text(), "=")
		if !ok || strings.HasPrefix(name, "#") || !secret.MatchString(name) || slices.Contains(Keys(), name) {
			continue
		}
		found++
		if !slices.Contains(Forbidden, name) {
			t.Errorf("%s is in .env.example but not forbidden", name)
		}
	}
	if found < 10 {
		t.Fatalf("found only %d secrets; is the template being read?", found)
	}
}

// pgx reads these in place of anything the URL leaves out, including a password file and options.
func TestThePostgreSQLVariablesPgxReadsAreForbidden(t *testing.T) {
	for _, name := range []string{"PGPASSWORD", "PGPASSFILE", "PGSERVICE", "PGSERVICEFILE", "PGUSER",
		"PGHOST", "PGDATABASE", "PGOPTIONS", "PGSSLMODE", "PGTARGETSESSIONATTRS"} {
		if !slices.Contains(Forbidden, name) {
			t.Errorf("%s is not forbidden", name)
		}
	}
}
