package ratelimit

import (
	"fmt"
	"sync"
	"testing"
	"time"
)

type clock struct {
	mu sync.Mutex
	t  time.Time
}

func newClock() *clock { return &clock{t: time.Date(2026, 12, 22, 9, 0, 0, 0, time.UTC)} }

func (c *clock) Now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.t
}

func (c *clock) Advance(d time.Duration) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.t = c.t.Add(d)
}

func TestTakeRefusesAtTheThresholdAndSaysHowLongToWait(t *testing.T) {
	c := newClock()
	l := New(60, MaxKeys, c.Now)
	for i := range 60 {
		if ok, _ := l.Take("a", 1); !ok {
			t.Fatalf("request %d refused", i+1)
		}
	}
	ok, wait := l.Take("a", 1)
	if ok || wait != time.Second {
		t.Fatalf("61st: ok=%v wait=%v, want refused after 1s", ok, wait)
	}
	// Other keys have their own buckets.
	if ok, _ := l.Take("b", 1); !ok {
		t.Fatal("another key was refused")
	}
	c.Advance(time.Second)
	if ok, _ := l.Take("a", 1); !ok {
		t.Fatal("refused after refilling one unit")
	}
	if ok, _ := l.Take("a", 1); ok {
		t.Fatal("refilled more than elapsed time allows")
	}
}

func TestRefillStopsAtCapacity(t *testing.T) {
	c := newClock()
	l := New(10, MaxKeys, c.Now)
	l.Take("a", 1)
	c.Advance(time.Hour)
	if ok, _ := l.Take("a", 10); !ok {
		t.Fatal("a full bucket refused its capacity")
	}
	if ok, _ := l.Take("a", 1); ok {
		t.Fatal("a bucket held more than its capacity")
	}
}

func TestMoreThanCapacityIsNeverAllowed(t *testing.T) {
	l := New(10, MaxKeys, newClock().Now)
	if ok, wait := l.Take("a", 11); ok || wait != time.Minute {
		t.Fatalf("ok=%v wait=%v", ok, wait)
	}
}

func TestGiveReturnsUnitsUpToCapacity(t *testing.T) {
	c := newClock()
	l := New(2, MaxKeys, c.Now)
	l.Take("a", 1)
	l.Take("a", 1)
	l.Give("a", 1)
	if ok, _ := l.Take("a", 1); !ok {
		t.Fatal("the returned unit was not available")
	}
	l.Give("a", 5)
	l.Take("a", 2)
	if ok, _ := l.Take("a", 1); ok {
		t.Fatal("Give raised a bucket above its capacity")
	}
	l.Give("unknown", 1)
	if l.Len() != 1 {
		t.Fatal("Give created a bucket")
	}
}

func TestAFullLimiterEvictsOnlyRefilledBuckets(t *testing.T) {
	c := newClock()
	l := New(60, 3, c.Now)
	for i := range 3 {
		l.Take(fmt.Sprint("key", i), 1)
	}
	// Every bucket is partly used, so none can be evicted and a new key is refused.
	if ok, wait := l.Take("new", 1); ok || wait != time.Minute {
		t.Fatalf("new key: ok=%v wait=%v", ok, wait)
	}
	// Evicting a partly used bucket would hand its key a full one. Refill all of them.
	c.Advance(time.Second)
	if ok, _ := l.Take("new", 1); !ok {
		t.Fatal("new key refused although every bucket had refilled")
	}
	if l.Len() != 1 {
		t.Fatalf("%d keys after eviction, want 1", l.Len())
	}
}

func TestSweepsAreRateLimited(t *testing.T) {
	c := newClock()
	l := New(60, 1, c.Now)
	l.Take("a", 60)
	l.Take("b", 1) // Sweeps, finds nothing to evict.
	c.Advance(sweepInterval / 2)
	// Bucket "a" is not full yet either way, but no sweep runs inside the interval. The client is told to
	// retry soon, because the next sweep may find room.
	if ok, wait := l.Take("c", 1); ok || wait != time.Second {
		t.Fatalf("a full limiter inside the sweep interval: ok=%v wait=%v", ok, wait)
	}
	c.Advance(time.Minute)
	if ok, _ := l.Take("c", 1); !ok {
		t.Fatal("refused after the interval and a full refill")
	}
}

func TestParallelTakesNeverExceedTheLimit(t *testing.T) {
	l := New(100, MaxKeys, newClock().Now)
	var wg sync.WaitGroup
	var mu sync.Mutex
	allowed := 0
	for range 50 {
		wg.Go(func() {
			for range 10 {
				if ok, _ := l.Take("a", 1); ok {
					mu.Lock()
					allowed++
					mu.Unlock()
				}
			}
		})
	}
	wg.Wait()
	if allowed != 100 {
		t.Fatalf("allowed %d, want exactly 100", allowed)
	}
}

func TestRetryAfterSecondsRoundsUp(t *testing.T) {
	for d, want := range map[time.Duration]int{0: 1, time.Millisecond: 1, time.Second: 1, 1001 * time.Millisecond: 2, time.Minute: 60} {
		if got := RetryAfterSeconds(d); got != want {
			t.Errorf("%v: got %d want %d", d, got, want)
		}
	}
}

func TestChargeEmptiesButNeverRefuses(t *testing.T) {
	c := newClock()
	l := New(2, MaxKeys, c.Now)
	l.Take("a", 1)
	l.Charge("a", 1)
	if ok, _ := l.Take("a", 1); ok {
		t.Fatal("the charge was not counted")
	}
	l.Charge("a", 5)
	c.Advance(30 * time.Second)
	if ok, _ := l.Take("a", 1); !ok {
		t.Fatal("a charge went below empty and delayed the refill")
	}
	l.Charge("unknown", 1)
	if l.Len() != 1 {
		t.Fatal("Charge created a bucket")
	}
}

func TestRecentForgetsAfterItsTTL(t *testing.T) {
	c := newClock()
	r := NewRecent[string](time.Minute, 2, false, c.Now)
	r.Add("a", "first")
	if v, ok := r.Get("a"); !ok || v != "first" || r.Has("b") {
		t.Fatal("Get disagrees with Add")
	}
	c.Advance(time.Minute)
	if r.Has("a") {
		t.Fatal("still remembered after its TTL")
	}
	r.Add("b", "")
	r.Remove("b")
	if r.Has("b") {
		t.Fatal("still remembered after Remove")
	}
}

func TestAFullNonEvictingSetAddsNothingUntilEntriesExpire(t *testing.T) {
	c := newClock()
	r := NewRecent[struct{}](time.Minute, 2, false, c.Now)
	r.Add("a", struct{}{})
	r.Add("b", struct{}{})
	r.Add("c", struct{}{})
	if r.Has("c") || !r.Has("a") || !r.Has("b") {
		t.Fatal("added past its bound, or lost an entry")
	}
	r.Add("a", struct{}{}) // Refreshing a known key is always allowed.
	c.Advance(30 * time.Second)
	if !r.Has("a") {
		t.Fatal("refresh was lost")
	}
	c.Advance(31 * time.Second)
	r.Add("c", struct{}{})
	if !r.Has("c") {
		t.Fatal("not added after entries expired")
	}
}

func TestAFullEvictingSetMakesRoom(t *testing.T) {
	c := newClock()
	r := NewRecent[struct{}](time.Minute, 3, true, c.Now)
	for _, k := range []string{"a", "b", "c", "d"} {
		r.Add(k, struct{}{})
	}
	held := 0
	for _, k := range []string{"a", "b", "c"} {
		if r.Has(k) {
			held++
		}
	}
	if !r.Has("d") || held != 2 {
		t.Fatalf("new key held %v, old keys held %d, want true and 2", r.Has("d"), held)
	}
}

// A new key evicts a random entry, so a flood cannot reliably push out a particular one.
func TestEvictionIsSpreadAcrossEntries(t *testing.T) {
	c := newClock()
	survived := 0
	for range 200 {
		r := NewRecent[struct{}](time.Minute, 100, true, c.Now)
		for i := range 100 {
			r.Add(fmt.Sprint("k", i), struct{}{})
		}
		r.Add("new", struct{}{})
		if r.Has("k0") {
			survived++
		}
	}
	// k0 is evicted with probability 1/100 each time.
	if survived < 180 {
		t.Fatalf("the oldest entry survived only %d of 200 evictions", survived)
	}
}

// A full set scans for expired entries at most once per sweepInterval, so a flood of new keys does not
// scan it on every call while holding the lock every request takes.
func TestAFullSetScansAtMostOncePerInterval(t *testing.T) {
	c := newClock()
	r := NewRecent[struct{}](time.Minute, 2, true, c.Now)
	r.Add("a", struct{}{})
	r.Add("b", struct{}{})
	r.Add("c", struct{}{}) // Full: scans now.
	first := r.lastScan
	c.Advance(sweepInterval / 2)
	r.Add("d", struct{}{})
	if r.lastScan != first {
		t.Fatal("scanned again inside the interval")
	}
	c.Advance(sweepInterval)
	r.Add("e", struct{}{})
	if r.lastScan == first {
		t.Fatal("did not scan after the interval")
	}
}
