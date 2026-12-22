package ratelimit

import (
	"math"
	"sync"
	"time"
)

// fairShareThreshold is how much of the gateway-wide bucket must be used before fair sharing applies
// (ADR-0008, section 3).
const fairShareThreshold = 0.75

// activeWindow is how long an organization counts as active after it last sent something.
const activeWindow = time.Minute

// FairShare is the gateway-wide bucket. Once more than 75% of it is used, an organization that sent more
// than its share in the last minute is refused first. The share is the bucket's per-minute value divided
// by the number of organizations active in the last minute, plus one: room for an organization that has
// sent nothing yet. So a few organizations cannot use up the gateway, and what is left goes to the
// others. An organization that is alone has no share to exceed (ADR-0011).
type FairShare struct {
	mu        sync.Mutex
	capacity  float64
	perSecond float64
	maxKeys   int
	now       func() time.Time
	tokens    float64
	updated   time.Time
	usage     map[string]*usage
	// The number of organizations active in the last minute, counted at most once per sweepInterval.
	active    int
	lastSweep time.Time
}

// usage estimates what an organization sent in the last minute from two fixed one-minute windows: all of
// the current one, plus the previous one weighted by how much of it is still within the last minute.
type usage struct {
	windowStart time.Time
	current     float64
	previous    float64
	last        time.Time
}

func (u *usage) roll(now time.Time) {
	elapsed := now.Sub(u.windowStart)
	switch {
	case elapsed < activeWindow:
	case elapsed < 2*activeWindow:
		u.previous, u.current = u.current, 0
		u.windowStart = u.windowStart.Add(activeWindow)
	default:
		u.previous, u.current = 0, 0
		u.windowStart = now
	}
}

func (u *usage) lastMinute(now time.Time) float64 {
	u.roll(now)
	remaining := 1 - float64(now.Sub(u.windowStart))/float64(activeWindow)
	return u.current + u.previous*remaining
}

// NewFairShare returns a gateway-wide bucket of perMinute units that tracks at most maxKeys
// organizations.
func NewFairShare(perMinute int, maxKeys int, now func() time.Time) *FairShare {
	return &FairShare{
		capacity:  float64(perMinute),
		perSecond: float64(perMinute) / 60,
		maxKeys:   maxKeys,
		now:       now,
		tokens:    float64(perMinute),
		updated:   now(),
		usage:     make(map[string]*usage),
	}
}

// Take removes n units for organization. It refuses, removing nothing, when the bucket holds fewer than
// n, or when more than 75% of it would be used and the organization already sent more than its share. A new
// organization is refused when maxKeys are tracked and none has been idle for a minute.
func (f *FairShare) Take(organization string, n float64) (ok bool, retryAfter time.Duration) {
	f.mu.Lock()
	defer f.mu.Unlock()
	now := f.now()
	f.refill(now)
	// Before the lookup, so a sweep never forgets the organization being charged.
	f.sweep(now)
	u, found := f.usage[organization]
	if !found {
		if len(f.usage) >= f.maxKeys {
			// Every tracked organization sent something in the last minute.
			return false, time.Second
		}
		u = &usage{windowStart: now}
	}
	if n > f.capacity {
		return false, time.Minute
	}
	if f.tokens < n {
		return false, f.wait(n - f.tokens)
	}
	if f.capacity-(f.tokens-n) > fairShareThreshold*f.capacity {
		active := f.active
		if !found || now.Sub(u.last) >= activeWindow {
			// This organization becomes active with this request.
			active++
		}
		share := f.capacity / float64(active+1)
		// "Sent more than its share", as ADR-0008 says: what this request adds is not counted.
		if active > 1 && u.lastMinute(now) > share {
			// Until enough of the bucket refills to bring it back under the threshold.
			return false, f.wait(n - (f.tokens - (1-fairShareThreshold)*f.capacity))
		}
	}
	f.tokens -= n
	u.roll(now)
	u.current += n
	u.last = now
	if !found {
		f.usage[organization] = u
		f.active++
	}
	return true, 0
}

// Give returns n units taken for organization, when a later limit refuses the request. Its usage is
// lowered too.
func (f *FairShare) Give(organization string, n float64) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.refill(f.now())
	f.tokens = math.Min(f.capacity, f.tokens+n)
	if u, found := f.usage[organization]; found {
		u.roll(f.now())
		u.current = math.Max(0, u.current-n)
	}
}

// Len returns the number of tracked organizations.
func (f *FairShare) Len() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return len(f.usage)
}

func (f *FairShare) refill(now time.Time) {
	if elapsed := now.Sub(f.updated).Seconds(); elapsed > 0 {
		f.tokens = math.Min(f.capacity, f.tokens+elapsed*f.perSecond)
	}
	f.updated = now
}

func (f *FairShare) wait(missing float64) time.Duration {
	return time.Duration(math.Ceil(max(missing, 0) / f.perSecond * float64(time.Second)))
}

// sweep recounts the organizations active in the last minute, at most once per sweepInterval, and
// forgets those idle for longer. Forgetting one grants nothing: it sent nothing in the last minute.
func (f *FairShare) sweep(now time.Time) {
	if now.Sub(f.lastSweep) < sweepInterval {
		return
	}
	f.lastSweep = now
	active := 0
	for key, u := range f.usage {
		if now.Sub(u.last) >= activeWindow {
			delete(f.usage, key)
			continue
		}
		active++
	}
	f.active = active
}
