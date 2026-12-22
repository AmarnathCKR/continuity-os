// Command relay publishes stored events to Kafka (ADR-0007, section 5). Start it with `make relay`.
package main

import (
	"context"
	"fmt"
	"os"
	"os/signal"
	"syscall"

	"github.com/AmarnathCKR/continuity-os/services/ingestion-gateway/internal/relay"
)

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	err := relay.Run(ctx, relay.Options{Lookup: os.LookupEnv, Output: os.Stdout})
	if err != nil {
		fmt.Fprintln(os.Stderr, "relay:", err)
		stop()
		os.Exit(1)
	}
}
