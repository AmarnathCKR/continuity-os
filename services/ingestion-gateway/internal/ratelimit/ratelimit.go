// Package ratelimit holds in-memory token buckets with a bounded number of keys (ADR-0008,
// section 3). Limits apply per gateway instance.
package ratelimit

import (
	"math"
	"sync"
	"time"
)

// MaxKeys is how many keys each limiter tracks at most.
const MaxKeys = 10_000

// sweepInterval keeps a flood of new keys from scanning the whole map on every request.
const sweepInterval = 100 * time.Millisecond

// Limiter is a set of token buckets, one per key. Each bucket holds up to the per-minute value and
// refills continuously.
type Limiter struct {
	mu        sync.Mutex
	capacity  float64
	perSecond float64
	maxKeys   int
	now       func() time.Time
	buckets   map[string]*bucket
	lastSweep time.Time
}

type bucket struct {
	tokens  float64
	updated time.Time
}

// New returns a limiter allowing perMinute units per key per minute. now is time.Now outside tests.
func New(perMinute int, maxKeys int, now func() time.Time) *Limiter {
	return &Limiter{
		capacity:  float64(perMinute),
		perSecond: float64(perMinute) / 60,
		maxKeys:   maxKeys,
		now:       now,
		buckets:   make(map[string]*bucket),
	}
}

// Take removes n units from key's bucket. If the bucket holds fewer, nothing is removed and it
// returns false with how long to wait. A new key is refused when the limiter is full and no bucket
// can be evicted.
func (l *Limiter) Take(key string, n float64) (ok bool, retryAfter time.Duration) {
	l.mu.Lock()
	defer l.mu.Unlock()
	now := l.now()
	b, found := l.buckets[key]
	if !found {
		if len(l.buckets) >= l.maxKeys {
			swept, room := l.sweep(now)
			if !room {
				// A sweep found nothing to evict, and every bucket refills completely within a minute.
				// A throttled sweep may find room a moment later.
				if swept {
					return false, time.Minute
				}
				return false, time.Second
			}
		}
		b = &bucket{tokens: l.capacity, updated: now}
		l.buckets[key] = b
	}
	l.refill(b, now)
	if n > l.capacity {
		return false, time.Minute
	}
	if b.tokens < n {
		return false, l.wait(n - b.tokens)
	}
	b.tokens -= n
	return true, 0
}

// Charge removes up to n units from key's bucket without refusing, so a failure found after the fact
// is counted. The bucket does not go below empty. It does nothing for an unknown key.
func (l *Limiter) Charge(key string, n float64) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if b, found := l.buckets[key]; found {
		l.refill(b, l.now())
		b.tokens = math.Max(0, b.tokens-n)
	}
}

// Give returns n units to key's bucket, up to its capacity. It does nothing for an unknown key.
func (l *Limiter) Give(key string, n float64) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if b, found := l.buckets[key]; found {
		l.refill(b, l.now())
		b.tokens = math.Min(l.capacity, b.tokens+n)
	}
}

// Check reports whether key's bucket holds at least n units, and if not how long to wait, without
// taking any. An unknown key has a full bucket.
func (l *Limiter) Check(key string, n float64) (ok bool, retryAfter time.Duration) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if n > l.capacity {
		return false, time.Minute
	}
	b, found := l.buckets[key]
	if !found {
		return true, 0
	}
	l.refill(b, l.now())
	if b.tokens < n {
		return false, l.wait(n - b.tokens)
	}
	return true, 0
}

// Len returns the number of tracked keys.
func (l *Limiter) Len() int {
	l.mu.Lock()
	defer l.mu.Unlock()
	return len(l.buckets)
}

func (l *Limiter) refill(b *bucket, now time.Time) {
	if elapsed := now.Sub(b.updated).Seconds(); elapsed > 0 {
		b.tokens = math.Min(l.capacity, b.tokens+elapsed*l.perSecond)
	}
	b.updated = now
}

func (l *Limiter) wait(missing float64) time.Duration {
	return time.Duration(math.Ceil(missing / l.perSecond * float64(time.Second)))
}

// sweep evicts buckets that have refilled completely. Evicting one gives its key nothing it would not
// have had anyway, so eviction never grants extra capacity. It reports whether it ran, and whether
// there is now room.
func (l *Limiter) sweep(now time.Time) (swept, room bool) {
	if now.Sub(l.lastSweep) < sweepInterval {
		return false, false
	}
	l.lastSweep = now
	for key, b := range l.buckets {
		l.refill(b, now)
		if b.tokens >= l.capacity {
			delete(l.buckets, key)
		}
	}
	return true, len(l.buckets) < l.maxKeys
}

// RetryAfterSeconds rounds a wait up to whole seconds for the Retry-After header, at least 1.
func RetryAfterSeconds(d time.Duration) int {
	return max(1, int(math.Ceil(d.Seconds())))
}

// Recent remembers keys, each with a value, for a fixed time, up to a bounded number. The gateway uses
// one for tokens that matched an active credential in the last minute, and one for tokens that failed.
type Recent[V any] struct {
	mu      sync.Mutex
	ttl     time.Duration
	maxKeys int
	// Whether a full set evicts an entry to make room, rather than refusing the new one.
	evict    bool
	now      func() time.Time
	seen     map[string]entry[V]
	lastScan time.Time
}

type entry[V any] struct {
	at    time.Time
	value V
}

// NewRecent returns an empty set whose entries last ttl. When it is full and nothing has expired, a new
// key either evicts an arbitrary entry (evict) or is not recorded.
func NewRecent[V any](ttl time.Duration, maxKeys int, evict bool, now func() time.Time) *Recent[V] {
	return &Recent[V]{ttl: ttl, maxKeys: maxKeys, evict: evict, now: now, seen: make(map[string]entry[V])}
}

// Get returns key's value if it was added within the last ttl.
func (r *Recent[V]) Get(key string) (V, bool) {
	r.mu.Lock()
	defer r.mu.Unlock()
	e, found := r.seen[key]
	if !found || r.now().Sub(e.at) >= r.ttl {
		var zero V
		return zero, false
	}
	return e.value, true
}

// Has reports whether key was added within the last ttl.
func (r *Recent[V]) Has(key string) bool {
	_, found := r.Get(key)
	return found
}

// Remove forgets key.
func (r *Recent[V]) Remove(key string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	delete(r.seen, key)
}

// Add records key now with value.
func (r *Recent[V]) Add(key string, value V) {
	r.mu.Lock()
	defer r.mu.Unlock()
	now := r.now()
	if _, found := r.seen[key]; !found && len(r.seen) >= r.maxKeys {
		// Expired entries are removed at most once per sweepInterval, so a flood of new keys does not
		// scan the whole set on every call.
		if now.Sub(r.lastScan) >= sweepInterval {
			r.lastScan = now
			for k, e := range r.seen {
				if now.Sub(e.at) >= r.ttl {
					delete(r.seen, k)
				}
			}
		}
		if len(r.seen) >= r.maxKeys {
			if !r.evict || r.maxKeys == 0 {
				return
			}
			// Map iteration starts at a random entry, so this evicts one at random: a flood of new keys
			// cannot target a particular one.
			for k := range r.seen {
				delete(r.seen, k)
				break
			}
		}
	}
	r.seen[key] = entry[V]{at: now, value: value}
}
