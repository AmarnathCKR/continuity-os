//go:build integration

package app

import (
	"context"
	"os"
	"os/exec"
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/AmarnathCKR/continuity-os/services/ingestion-gateway/internal/testdb"
)

// The sample shop sends its checkouts through a proxy that loses answers after the gateway has committed.
// The database, not the producer, shows that every event is stored exactly once.
func TestLostAnswersStoreEveryEventOnce(t *testing.T) {
	db := testdb.Get(t)
	address, logs, _ := startWithOptions(t, settings(db.IngestURL), Options{})
	p := newProducer(t, db, address, testdb.CredentialOptions{})
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, "node", "../../../../apps/sample-commerce/src/main.ts", "20")
	cmd.Env = []string{"PATH=" + os.Getenv("PATH"),
		"SAMPLE_COMMERCE_INGEST_URL=http://" + address, "SAMPLE_COMMERCE_AGENT_TOKEN=" + p.token}
	output, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("%v\n%s", err, output)
	}
	if !regexp.MustCompile(`answers lost +[1-9]`).Match(output) || !regexp.MustCompile(`duplicate +[1-9]`).Match(output) {
		t.Fatalf("no answer was lost and retried, so the run shows nothing:\n%s", output)
	}
	if strings.Contains(string(output), p.token) || strings.Contains(logs.String(), p.token) {
		t.Error("the token was printed or logged")
	}

	if stored, queued := p.rows(t); stored != 60 || queued != 60 {
		t.Errorf("%d events stored and %d queued, want 60", stored, queued)
	}
	// 60 different event IDs, in 20 checkouts that each have their three steps in order.
	var events, checkouts, inOrder, skewed int
	db.QueryRow(t, `
WITH steps AS (
  SELECT correlation_id, array_agg(type ORDER BY event_time) AS types, array_agg(sequence ORDER BY event_time) AS sequences
  FROM continuityos.event_inbox WHERE credential_id = $1 GROUP BY correlation_id
)
SELECT (SELECT count(DISTINCT event_id) FROM continuityos.event_inbox WHERE credential_id = $1),
  count(*),
  count(*) FILTER (WHERE types = ARRAY['com.continuityos.order.created', 'com.continuityos.payment.captured',
    'com.continuityos.order.completed'] AND sequences = ARRAY['0000000001', '0000000002', '0000000003']),
  (SELECT count(*) FROM continuityos.event_inbox WHERE credential_id = $1 AND clock_skew)
FROM steps`, []any{&events, &checkouts, &inOrder, &skewed}, p.credentialID)
	if events != 60 || checkouts != 20 || inOrder != 20 || skewed != 0 {
		t.Errorf("%d event IDs in %d checkouts, %d of them in order; %d events with clock skew",
			events, checkouts, inOrder, skewed)
	}
}
