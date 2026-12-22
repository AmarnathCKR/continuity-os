// Package logging makes the structured logger that every program of this module uses.
package logging

import (
	"io"
	"log/slog"
)

// New writes JSON lines with the service's name, version and environment. level is a LOG_LEVEL value.
func New(service, version, environment, level string, output io.Writer) *slog.Logger {
	var handler slog.Handler
	if level == "silent" {
		handler = slog.DiscardHandler
	} else {
		handler = slog.NewJSONHandler(output, &slog.HandlerOptions{Level: slogLevel(level)})
	}
	return slog.New(handler).With(
		slog.String("service", service),
		slog.String("version", version),
		slog.String("environment", environment),
	)
}

// slogLevel maps the control API's level names onto slog's.
func slogLevel(name string) slog.Level {
	switch name {
	case "fatal", "error":
		return slog.LevelError
	case "warn":
		return slog.LevelWarn
	case "debug", "trace":
		return slog.LevelDebug
	default:
		return slog.LevelInfo
	}
}
