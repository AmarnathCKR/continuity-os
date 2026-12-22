package broker

import (
	"context"
	"errors"
	"net"
	"sync/atomic"
	"testing"
	"time"
)

// The addresses are reserved for documentation, and nothing is sent to them.
func TestTheDialerReachesThisMachineOnly(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	var refused atomic.Bool
	dial := LoopbackDialer(&refused)
	for _, address := range []string{"192.0.2.1:9092", "[2001:db8::1]:9092"} {
		if _, err := dial(ctx, "tcp", address); !errors.Is(err, ErrRemote) {
			t.Errorf("%s: got %v", address, err)
		}
		if !refused.Swap(false) {
			t.Errorf("%s: the refusal was not recorded", address)
		}
	}
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	_, port, _ := net.SplitHostPort(listener.Addr().String())
	for _, host := range []string{"127.0.0.1", "localhost"} {
		conn, err := dial(ctx, "tcp", net.JoinHostPort(host, port))
		if err != nil {
			t.Errorf("%s: %v", host, err)
			continue
		}
		_ = conn.Close()
	}
}
