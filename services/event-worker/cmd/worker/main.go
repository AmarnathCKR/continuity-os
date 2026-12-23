// Command worker builds correlation summaries from the event stream (ADR-0007, section 7). Start it with `make worker`.
// `worker dlq-replay` copies dead letters back to the stream instead. Start that with `make dlq-replay`.
package main

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/signal"
	"syscall"

	"github.com/AmarnathCKR/continuity-os/services/event-worker/internal/worker"
)

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	if err := run(ctx, os.Args[1:]); err != nil {
		fmt.Fprintln(os.Stderr, "worker:", err)
		stop()
		os.Exit(1)
	}
}

func run(ctx context.Context, args []string) error {
	switch {
	case len(args) == 0:
		return worker.Run(ctx, worker.Options{Lookup: os.LookupEnv, Output: os.Stdout})
	case args[0] == "dlq-replay":
		selection, err := worker.ParseSelection(args[1:])
		if err != nil {
			return err
		}
		return worker.Replay(ctx, selection, worker.ReplayOptions{Lookup: os.LookupEnv, Output: os.Stdout})
	default:
		return errors.New("the only command is dlq-replay")
	}
}
