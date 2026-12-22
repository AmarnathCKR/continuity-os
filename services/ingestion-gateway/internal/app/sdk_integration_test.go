//go:build integration

package app

import (
	"bytes"
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"testing"
	"time"

	"github.com/AmarnathCKR/continuity-os/services/ingestion-gateway/internal/testdb"
)

// The TypeScript SDK and the gateway agree on requests, responses and outcomes. The SDK's own tests use a
// gateway in memory.
func TestTheSDKDeliversToTheGateway(t *testing.T) {
	db := testdb.Get(t)
	address, _, _ := startWithOptions(t, settings(db.IngestURL), Options{})
	p := newProducer(t, db, address, testdb.CredentialOptions{})
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	// More than one request holds.
	cmd := exec.CommandContext(ctx, "node", "../../../../agents/typescript-sdk/integration/send-events.ts", "150")
	cmd.Env = []string{"PATH=" + os.Getenv("PATH"), "SDK_TEST_URL=http://" + address, "SDK_TEST_TOKEN=" + p.token}
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	output, err := cmd.Output()
	if err != nil {
		t.Fatalf("%v\n%s", err, stderr.String())
	}
	var outcomes []struct {
		Delivered              bool
		Status, RecordID, Code string
	}
	if err := json.Unmarshal(output, &outcomes); err != nil {
		t.Fatalf("%v: %s", err, output)
	}
	if len(outcomes) != 153 {
		t.Fatalf("%d outcomes", len(outcomes))
	}
	for i, o := range outcomes[:150] {
		if !o.Delivered || o.Status != "accepted" || o.RecordID == "" {
			t.Fatalf("event %d: %+v", i, o)
		}
	}
	invalid, first, repeat := outcomes[150], outcomes[151], outcomes[152]
	if invalid.Delivered || invalid.Status != "rejected" || invalid.Code != "INVALID_ATTRIBUTE" {
		t.Errorf("the invalid event: %+v", invalid)
	}
	if first.Status != "accepted" || !repeat.Delivered || repeat.Status != "duplicate" || repeat.RecordID != first.RecordID {
		t.Errorf("the repeated event: %+v, then %+v", first, repeat)
	}
	if stored, queued := p.rows(t); stored != 151 || queued != 151 {
		t.Errorf("%d events stored and %d queued, want 151", stored, queued)
	}
}
