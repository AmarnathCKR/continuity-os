// Package broker connects to the local Kafka broker, which has no authentication or encryption (ADR-0007).
package broker

import (
	"context"
	"errors"
	"net"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/twmb/franz-go/pkg/kerr"
	"github.com/twmb/franz-go/pkg/kgo"
)

// ErrRemote means a broker's address is not on this machine.
var ErrRemote = errors.New("the broker is not on this machine")

// ErrUnconfirmed means a wait ended before the broker answered.
var ErrUnconfirmed = errors.New("not confirmed in time")

// LoopbackDialer connects to this machine only. The setting names the first broker, but brokers then tell the client
// which addresses to use, so the check is made where connections are: after the name is resolved, before
// anything is sent. Messages hold every organization's event attributes, and nothing encrypts them. refused is set
// when a connection was refused, because the Kafka client can report another error in its place.
func LoopbackDialer(refused *atomic.Bool) Dialer {
	dialer := &net.Dialer{
		Timeout: 5 * time.Second,
		ControlContext: func(_ context.Context, _, address string, _ syscall.RawConn) error {
			host, _, err := net.SplitHostPort(address)
			if ip := net.ParseIP(host); err != nil || ip == nil || !ip.IsLoopback() {
				refused.Store(true)
				return ErrRemote
			}
			return nil
		},
	}
	return dialer.DialContext
}

// Dialer opens a connection to a broker.
type Dialer func(ctx context.Context, network, address string) (net.Conn, error)

// Describe names a broker failure safely for the log: Kafka's error code, or a kind. Other messages are not used,
// because they can name hosts.
func Describe(err error) string {
	var (
		code     *kerr.Error
		tooLarge *kgo.ErrDecompressTooLarge
	)
	switch {
	case errors.As(err, &code):
		return code.Message
	case errors.As(err, &tooLarge):
		return "a batch expands too much to be read"
	case errors.Is(err, ErrRemote):
		return ErrRemote.Error()
	case errors.Is(err, ErrUnconfirmed), errors.Is(err, context.DeadlineExceeded):
		return "timed out"
	default:
		return "no connection"
	}
}

// IsRejected reports whether Kafka, or its client, refused a message for what the message itself is: its size, or a
// record that the topic does not allow. Every other failure is the broker's, the topic's or the network's. That includes
// INVALID_TIMESTAMP: a message carries the time it was sent, so Kafka refuses it when this machine's clock and the
// broker's are far apart, whatever the message holds.
func IsRejected(err error) bool {
	var code *kerr.Error
	if !errors.As(err, &code) {
		return false
	}
	switch code.Code {
	case kerr.MessageTooLarge.Code, kerr.RecordListTooLarge.Code, kerr.InvalidRecord.Code:
		return true
	default:
		return false
	}
}
