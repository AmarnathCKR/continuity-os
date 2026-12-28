package engine

import (
	"encoding/json"
	"strings"
	"testing"
	"time"
)

func TestKeys(t *testing.T) {
	long := strings.Repeat("é", 256)
	for _, c := range []struct {
		data, path, want string
		ok               bool
	}{
		{`{"orderId": "o-1"}`, "data.orderId", "s:o-1", true},
		{`{"orderId": 7}`, "data.orderId", "i:7", true},
		{`{"orderId": 7.0}`, "data.orderId", "i:7", true},
		{`{"orderId": 7e0}`, "data.orderId", "i:7", true},
		{`{"orderId": 70e-1}`, "data.orderId", "i:7", true},
		{`{"orderId": -0}`, "data.orderId", "i:0", true},
		{`{"orderId": "7"}`, "data.orderId", "s:7", true},
		// Exactly, beyond float64's 2^53, and at both ends of the signed 64-bit range.
		{`{"orderId": 9007199254740993}`, "data.orderId", "i:9007199254740993", true},
		{`{"orderId": 9223372036854775807}`, "data.orderId", "i:9223372036854775807", true},
		{`{"orderId": -9223372036854775808}`, "data.orderId", "i:-9223372036854775808", true},
		{`{"orderId": 9223372036854775808}`, "data.orderId", "", false},
		{`{"orderId": 7.5}`, "data.orderId", "", false},
		{`{"orderId": 1e100000000}`, "data.orderId", "", false},
		{`{"orderId": 1e19}`, "data.orderId", "", false},
		// jsonb keeps a number's scale, so stored data can hold many trailing zeros.
		{`{"orderId": 7.` + strings.Repeat("0", 41) + `}`, "data.orderId", "i:7", true},
		{`{"orderId": 7.` + strings.Repeat("0", 1001) + `}`, "data.orderId", "", false},
		{`{"orderId": 1E2}`, "data.orderId", "i:100", true},
		{`{"orderId": 0.70e1}`, "data.orderId", "i:7", true},
		{`{"orderId": ""}`, "data.orderId", "", false},
		{`{"orderId": "` + long + `"}`, "data.orderId", "s:" + long, true},
		{`{"orderId": "` + long + `x"}`, "data.orderId", "", false},
		{`{"orderId": true}`, "data.orderId", "", false},
		{`{"orderId": null}`, "data.orderId", "", false},
		{`{"orderId": {"id": 1}}`, "data.orderId", "", false},
		{`{"orderId": [1]}`, "data.orderId", "", false},
		{`{}`, "data.orderId", "", false},
		{`{"order": {"id": "o-9"}}`, "data.order.id", "s:o-9", true},
		{`{"order": "o-9"}`, "data.order.id", "", false},
		{`{"orderId": "o-1"}`, "payload.orderId", "", false},
		{`not json`, "data.orderId", "", false},
	} {
		got, ok := KeyAt(json.RawMessage(c.data), c.path)
		if got != c.want || ok != c.ok {
			t.Errorf("%s at %s: got %q %v, want %q %v", c.data, c.path, got, ok, c.want, c.ok)
		}
	}
}

// Number text is bounded before exact parsing. big.Rat refuses exponents from 10^7 itself, but builds
// 10^1000000 in about 23 ms, so a producer could make each key cost that much.
func TestAHugeExponentIsRefusedQuickly(t *testing.T) {
	started := time.Now()
	for range 100 {
		if _, ok := KeyAt(json.RawMessage(`{"orderId": 1e1000000}`), "data.orderId"); ok {
			t.Fatal("accepted")
		}
	}
	if elapsed := time.Since(started); elapsed > time.Second {
		t.Fatalf("took %v", elapsed)
	}
}
