package ratelimit

import "sync"

// InFlight caps how many requests each key may have running at once. It tracks only keys with a request
// running, so its size is bounded by the number of requests.
type InFlight struct {
	mu      sync.Mutex
	max     int
	running map[string]int
}

// NewInFlight allows max requests per key at once.
func NewInFlight(max int) *InFlight {
	return &InFlight{max: max, running: make(map[string]int)}
}

// Start counts a request for key, or reports false if key already has the most it may. Call Done once for
// each request that started.
func (f *InFlight) Start(key string) bool {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.running[key] >= f.max {
		return false
	}
	f.running[key]++
	return true
}

// Done ends a request that Start counted.
func (f *InFlight) Done(key string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.running[key]--; f.running[key] <= 0 {
		delete(f.running, key)
	}
}
