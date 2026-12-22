// Command worker builds correlation summaries from the event stream (ADR-0007, section 7). Start it with `make worker`.
package main

import (
	"context"
	"fmt"
	"os"
	"os/signal"
	"syscall"

	"github.com/AmarnathCKR/continuity-os/services/event-worker/internal/worker"
)

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	err := worker.Run(ctx, worker.Options{Lookup: os.LookupEnv, Output: os.Stdout})
	if err != nil {
		fmt.Fprintln(os.Stderr, "worker:", err)
		stop()
		os.Exit(1)
	}
}
