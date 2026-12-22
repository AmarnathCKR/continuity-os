// Package testkit holds small helpers that several programs' tests share.
package testkit

import (
	"bytes"
	"sync"
	"testing"
	"time"
)

// WaitLimit is how long Eventually waits.
const WaitLimit = 20 * time.Second

// Eventually waits until condition holds, and fails the test if it does not in time.
func Eventually(t testing.TB, what string, condition func() bool) {
	t.Helper()
	EventuallyWithin(t, WaitLimit, what, condition)
}

// EventuallyWithin is Eventually with a limit of its own.
func EventuallyWithin(t testing.TB, limit time.Duration, what string, condition func() bool) {
	t.Helper()
	deadline := time.Now().Add(limit)
	for !condition() {
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting: %s", what)
		}
		time.Sleep(5 * time.Millisecond)
	}
}

// Buffer collects a program's output, also while it writes.
type Buffer struct {
	mu  sync.Mutex
	out bytes.Buffer
}

func (b *Buffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.out.Write(p)
}

func (b *Buffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.out.String()
}
