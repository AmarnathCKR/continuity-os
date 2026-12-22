package retry

import (
	"context"
	"testing"
	"time"
)

func TestBackoffDoublesToItsLimitAndResets(t *testing.T) {
	b := Backoff{First: 500, Longest: 3000}
	for _, want := range []time.Duration{500, 1000, 2000, 3000, 3000} {
		if got := b.Next(); got != want {
			t.Fatalf("got %d, want %d", got, want)
		}
	}
	b.Reset()
	if got := b.Next(); got != 500 {
		t.Fatalf("got %d after a reset", got)
	}
}

func TestSleepEndsWithItsContext(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	started := time.Now()
	Sleep(ctx, time.Minute)
	if elapsed := time.Since(started); elapsed > 10*time.Second {
		t.Fatalf("slept for %s", elapsed)
	}
}
