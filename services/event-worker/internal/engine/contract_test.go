package engine

import (
	"encoding/json"
	"errors"
	"strings"
	"testing"
	"time"
)

// Every normalized form among the contract schema's shared fixtures decodes, as task 02 promised
// (ADR-0013, section 4): the control API stores exactly these.
func TestEveryNormalizedFixtureDecodes(t *testing.T) {
	var cases []struct {
		Name   string `json:"name"`
		Expect struct {
			OK         bool            `json:"ok"`
			Normalized json.RawMessage `json:"normalized"`
		} `json:"expect"`
	}
	readJSON(t, "../../../../packages/contract-schema/fixtures/documents.json", &cases)
	decoded := 0
	for _, c := range cases {
		if !c.Expect.OK || c.Expect.Normalized == nil {
			continue
		}
		contract, err := DecodeContract(c.Expect.Normalized)
		if err != nil {
			t.Errorf("%s: %v", c.Name, err)
			continue
		}
		if len(contract.Rules) == 0 || contract.AllowedLateness < 10*time.Second {
			t.Errorf("%s: decoded without its rules or lateness", c.Name)
		}
		decoded++
	}
	if decoded < 5 {
		t.Fatalf("only %d normalized fixtures decoded", decoded)
	}
}

func TestTheSampleContractDecodesAsWritten(t *testing.T) {
	c := contracts(t)["both"]
	if c.AggregateKey != "data.orderId" || c.AllowedLateness != 10*time.Second || len(c.Rules) != 2 {
		t.Fatalf("decoded %+v", c)
	}
	count, sequence := c.Rules[0], c.Rules[1]
	if count.Kind != AggregateCount || count.Threshold != 1 || count.Window != time.Minute || count.GroupBy != "data.orderId" {
		t.Errorf("count rule %+v", count)
	}
	if sequence.Kind != TemporalSequence || sequence.Within != 30*time.Second ||
		!sequence.EndTypes["com.example.order.failed"] || sequence.StartType != "com.example.payment.captured" {
		t.Errorf("sequence rule %+v", sequence)
	}
	if got := c.DrainUntil(t0, 100*time.Second); !got.Equal(t0.Add(170 * time.Second)) {
		t.Errorf("drain until %v", got.Sub(t0))
	}
}

// A document that is not a normalized contract of this release is refused, never half understood.
func TestOtherDocumentsAreRefused(t *testing.T) {
	var documents map[string]json.RawMessage
	readJSON(t, "testdata/contracts.json", &documents)
	base := string(documents["both"])
	for name, change := range map[string][2]string{
		"an unknown field":            {`"kind":`, `"extra": 1, "kind":`},
		"another apiVersion":          {`continuityos.io/v1alpha1`, `continuityos.io/v2`},
		"an expression rule":          {`"type": "aggregate_count"`, `"type": "expression"`},
		"an authored path":            {`"aggregateKey": "data.orderId"`, `"aggregateKey": "payload.orderId"`},
		"lateness below 10 s":         {`"allowedLatenessMs": 10000`, `"allowedLatenessMs": 9999`},
		"a window of 0":               {`"windowMs": 60000`, `"windowMs": 0`},
		"an unlisted counted type":    {`"eventType": "com.example.payment.captured",`, `"eventType": "com.example.payment.refunded",`},
		"an end type that is a start": {`"com.example.order.completed",`, `"com.example.payment.captured",`},
		"a misspelt member":           {`"windowMs": 60000`, `"WindowMs": 60000`},
		"a member spelt twice":        {`"windowMs": 60000`, `"windowMs": 60000, "WINDOWMS": 1`},
		"no objectives":               {`"objectives": {`, `"objectivesGone": {`},
		"a threshold above 1000":      {`"threshold": 1,`, `"threshold": 1001,`},
		"another severity":            {`"severity": "critical"`, `"severity": "urgent"`},
		"a repeated invariant ID":     {`"id": "paid-order-ends"`, `"id": "payment-at-most-once"`},
		"two documents":               {strings.TrimSpace(base), strings.TrimSpace(base) + "\n{}"},
	} {
		document := strings.Replace(base, change[0], change[1], 1)
		if document == base {
			t.Fatalf("%s: the change did not apply", name)
		}
		if _, err := DecodeContract([]byte(document)); !errors.Is(err, ErrInvalidContract) {
			t.Errorf("%s: got %v", name, err)
		}
	}
}
