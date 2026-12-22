package settings

import (
	"bufio"
	"os"
	"regexp"
	"slices"
	"strings"
	"testing"
)

func TestAProgramMayReadItsOwnURLOnly(t *testing.T) {
	forbidden := AllSecretsBut("WORKER_DATABASE_URL")
	if slices.Contains(forbidden, "WORKER_DATABASE_URL") || len(forbidden) != len(secrets)-1 {
		t.Fatalf("%d of %d secrets are forbidden, want all but the program's own", len(forbidden), len(secrets))
	}
	// Making one program's list must not change another's.
	if !slices.Contains(secrets, "WORKER_DATABASE_URL") {
		t.Fatal("the shared list lost a name")
	}
}

// Every credential in .env.example must be listed, so a new secret added there cannot reach a program unnoticed.
func TestEverySecretInTheEnvTemplateIsListed(t *testing.T) {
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
		if !ok || strings.HasPrefix(name, "#") || !secret.MatchString(name) {
			continue
		}
		found++
		if !slices.Contains(secrets, name) {
			t.Errorf("%s is in .env.example but not in the list", name)
		}
	}
	if found < 10 {
		t.Fatalf("found only %d secrets; is the template being read?", found)
	}
}

// pgx reads these in place of anything the URL leaves out, including a password file and options.
func TestThePostgreSQLVariablesPgxReadsAreListed(t *testing.T) {
	for _, name := range []string{"PGPASSWORD", "PGPASSFILE", "PGSERVICE", "PGSERVICEFILE", "PGUSER",
		"PGHOST", "PGDATABASE", "PGOPTIONS", "PGSSLMODE", "PGTARGETSESSIONATTRS"} {
		if !slices.Contains(secrets, name) {
			t.Errorf("%s is not in the list", name)
		}
	}
}
