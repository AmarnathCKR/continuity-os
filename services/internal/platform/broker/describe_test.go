package broker

import (
	"context"
	"errors"
	"fmt"
	"io"
	"testing"

	"github.com/twmb/franz-go/pkg/kerr"
	"github.com/twmb/franz-go/pkg/kgo"
)

func TestAFailureIsDescribedWithoutItsText(t *testing.T) {
	for want, err := range map[string]error{
		"NOT_ENOUGH_REPLICAS":                 fmt.Errorf("secret-host: %w", kerr.NotEnoughReplicas),
		"the broker is not on this machine":   fmt.Errorf("secret-host: %w", ErrRemote),
		"timed out":                           fmt.Errorf("secret-host: %w", ErrUnconfirmed),
		"no connection":                       errors.New("dial tcp secret-host"),
		"a batch expands too much to be read": &kgo.ErrDecompressTooLarge{Topic: "secret-topic"},
	} {
		if got := Describe(err); got != want {
			t.Errorf("%v: got %q, want %q", err, got, want)
		}
	}
	if got := Describe(context.DeadlineExceeded); got != "timed out" {
		t.Errorf("a deadline: got %q", got)
	}
}

// Anything but the message's own failure is an outage, which must never be held against the message.
func TestOnlyAMessagesOwnFailuresAreRejections(t *testing.T) {
	for _, own := range []error{kerr.MessageTooLarge, kerr.RecordListTooLarge, fmt.Errorf("wrapped: %w", kerr.InvalidRecord)} {
		if !IsRejected(own) {
			t.Errorf("%v is the message's own failure", own)
		}
	}
	for _, other := range []error{nil, kerr.UnknownTopicOrPartition, kerr.InvalidTimestamp, kerr.CorruptMessage,
		kerr.TopicAuthorizationFailed, io.ErrUnexpectedEOF, ErrUnconfirmed, ErrRemote} {
		if IsRejected(other) {
			t.Errorf("%v is not the message's fault", other)
		}
	}
}
