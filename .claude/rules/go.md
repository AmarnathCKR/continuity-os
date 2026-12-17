---
paths:
  - "services/**/*.go"
  - "agents/**/*.go"
---
# Go service and agent rules
- Follow idiomatic Go, `gofmt`, `go vet`, and the repository's pinned Go version.
- Pass `context.Context` explicitly as the first parameter for operations that can block; propagate cancellation and deadlines.
- Return errors with context; wrap using `%w` when callers need to inspect the cause. Do not panic for expected failures.
- Keep goroutine lifetimes owned and bounded. Every goroutine needs a cancellation/shutdown path and a clear owner.
- Bound worker pools, channels, queues, memory buffers, and concurrent requests. Apply backpressure instead of unbounded buffering.
- Protect shared mutable state with the simplest correct synchronization or avoid sharing it.
- Make handlers and consumers idempotent where retries or at-least-once delivery are possible.
- Add table-driven tests and race-sensitive tests when concurrency is involved. Run `go test ./...`, `go test -race ./...`, and `go vet ./...` when the module is present.
