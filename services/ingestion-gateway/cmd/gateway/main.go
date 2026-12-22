// Command gateway is the ContinuityOS ingestion gateway (ADR-0007). Start it with `make gateway`.
package main

import (
	"context"
	"fmt"
	"os"
	"os/signal"
	"syscall"

	"github.com/AmarnathCKR/continuity-os/services/ingestion-gateway/internal/app"
)

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	err := app.Run(ctx, app.Options{Lookup: os.LookupEnv, Output: os.Stdout})
	if err != nil {
		fmt.Fprintln(os.Stderr, "ingestion gateway:", err)
		stop()
		os.Exit(1)
	}
}
