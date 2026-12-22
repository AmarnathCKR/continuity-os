// Package broker connects to the local Kafka broker, which has no authentication or encryption (ADR-0007).
package broker

import (
	"context"
	"errors"
	"net"
	"sync/atomic"
	"syscall"
	"time"
)

// ErrRemote means a broker's address is not on this machine.
var ErrRemote = errors.New("the broker is not on this machine")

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
