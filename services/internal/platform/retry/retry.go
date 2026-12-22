// Package retry holds the waits between attempts at something that is unavailable.
package retry

import (
	"context"
	"time"
)

// Backoff doubles from its first wait to its longest.
type Backoff struct {
	First, Longest time.Duration
	next           time.Duration
}

// Next returns how long to wait now.
func (b *Backoff) Next() time.Duration {
	wait := max(b.next, b.First)
	b.next = min(2*wait, b.Longest)
	return wait
}

// Reset starts over from the first wait.
func (b *Backoff) Reset() { b.next = 0 }

// Sleep waits, or returns early when ctx ends.
func Sleep(ctx context.Context, d time.Duration) {
	timer := time.NewTimer(d)
	defer timer.Stop()
	select {
	case <-timer.C:
	case <-ctx.Done():
	}
}
