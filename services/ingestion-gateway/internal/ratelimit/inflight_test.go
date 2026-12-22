package ratelimit

import "testing"

func TestInFlightCapsEachKeyAlone(t *testing.T) {
	f := NewInFlight(2)
	if !f.Start("a") || !f.Start("a") || f.Start("a") {
		t.Fatal("a may have exactly 2 running")
	}
	if !f.Start("b") {
		t.Fatal("a's requests counted against b")
	}
	f.Done("a")
	if !f.Start("a") || f.Start("a") {
		t.Fatal("ending one request makes room for exactly one")
	}
	f.Done("a")
	f.Done("a")
	f.Done("b")
	if len(f.running) != 0 {
		t.Fatalf("still tracking %v", f.running)
	}
}
