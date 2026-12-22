package ratelimit

import (
	"fmt"
	"testing"
	"time"
)

func TestOneOrganizationAloneMayUseTheWholeBucket(t *testing.T) {
	c := newClock()
	f := NewFairShare(100, 10, c.Now)
	for i := range 10 {
		if ok, _ := f.Take("a", 10); !ok {
			t.Fatalf("take %d refused", i)
		}
	}
	ok, wait := f.Take("a", 1)
	if ok || wait <= 0 {
		t.Fatalf("an empty bucket must refuse with a wait: %v %v", ok, wait)
	}
	// 100 a minute refills 10 in 6 seconds. Nobody else is active, so what it sent in the last minute never
	// counts against it.
	for range 10 {
		c.Advance(6 * time.Second)
		if ok, _ := f.Take("a", 10); !ok {
			t.Fatal("refused after refilling")
		}
	}
}

// ADR-0008, section 3: two flooding organizations cannot refuse a third.
func TestTwoFloodingOrganizationsCannotRefuseAThird(t *testing.T) {
	c := newClock()
	f := NewFairShare(100, 10, c.Now)
	if ok, _ := f.Take("c", 1); !ok {
		t.Fatal("c refused")
	}
	refusedA, refusedB := false, false
	for !refusedA || !refusedB {
		if ok, wait := f.Take("a", 5); !ok {
			refusedA = true
			if wait <= 0 {
				t.Fatal("no Retry-After for a")
			}
		}
		if ok, _ := f.Take("b", 5); !ok {
			refusedB = true
		}
	}
	// Three organizations are active, so each may send 25 before being refused above 75% use.
	for range 4 {
		if ok, _ := f.Take("c", 5); !ok {
			t.Fatal("the third organization was refused while the two flooding ones used the gateway")
		}
	}
}

// The same, when the third has sent nothing before the flood, with the default ratio of limits: each
// organization may send half of the gateway's bytes.
func TestTwoFloodingOrganizationsLeaveRoomForANewcomer(t *testing.T) {
	c := newClock()
	f := NewFairShare(64, 10, c.Now)
	for range 32 {
		_, _ = f.Take("a", 1)
		_, _ = f.Take("b", 1)
	}
	for range 8 {
		if ok, _ := f.Take("newcomer", 1); !ok {
			t.Fatal("two flooding organizations left nothing for a third")
		}
	}
}

func TestBelowThreeQuartersNobodyIsRefusedForTheirShare(t *testing.T) {
	c := newClock()
	f := NewFairShare(100, 10, c.Now)
	for _, org := range []string{"a", "b", "c", "d"} {
		_, _ = f.Take(org, 1)
	}
	// d has its share of 20 plus more, but 71 of 100 used is under the threshold.
	if ok, _ := f.Take("d", 67); !ok {
		t.Fatal("refused below 75% use")
	}
	if ok, _ := f.Take("d", 5); ok {
		t.Fatal("d exceeded its share above 75% use")
	}
	if ok, _ := f.Take("a", 5); !ok {
		t.Fatal("a, under its share, was refused")
	}
}

func TestShareCountsOnlyOrganizationsActiveInTheLastMinute(t *testing.T) {
	c := newClock()
	f := NewFairShare(100, 10, c.Now)
	_, _ = f.Take("idle", 1)
	c.Advance(2 * time.Minute)
	// "idle" no longer counts, so a alone has the whole share.
	if ok, _ := f.Take("a", 90); !ok {
		t.Fatal("an idle organization still counted")
	}
	if got := f.Len(); got != 1 {
		t.Fatalf("tracking %d organizations, want 1", got)
	}
}

func TestGiveReturnsUnitsAndUsage(t *testing.T) {
	c := newClock()
	f := NewFairShare(100, 10, c.Now)
	_, _ = f.Take("b", 1)
	_, _ = f.Take("a", 70)
	// a is at 70 of a share of 50, but under 75% used.
	f.Give("a", 70)
	if ok, _ := f.Take("a", 75); !ok {
		t.Fatal("given units were not returned")
	}
}

func TestFullTrackerRefusesNewOrganizationsWithoutEvicting(t *testing.T) {
	c := newClock()
	f := NewFairShare(1000, 3, c.Now)
	for i := range 3 {
		if ok, _ := f.Take(fmt.Sprint(i), 1); !ok {
			t.Fatal("refused")
		}
	}
	if ok, wait := f.Take("new", 1); ok || wait <= 0 {
		t.Fatalf("a new organization must be refused while all are active: %v %v", ok, wait)
	}
	if ok, _ := f.Take("0", 1); !ok {
		t.Fatal("a tracked organization was refused")
	}
	c.Advance(time.Minute + sweepInterval)
	if ok, _ := f.Take("new", 1); !ok {
		t.Fatal("still refused after the others went idle")
	}
}

func TestRequestLargerThanTheBucketIsRefused(t *testing.T) {
	f := NewFairShare(100, 10, newClock().Now)
	if ok, wait := f.Take("a", 101); ok || wait != time.Minute {
		t.Fatalf("got %v %v", ok, wait)
	}
}

func TestCheckTakesNothing(t *testing.T) {
	c := newClock()
	l := New(10, 10, c.Now)
	if ok, _ := l.Check("a", 10); !ok {
		t.Fatal("an unknown key has a full bucket")
	}
	if ok, wait := l.Check("a", 11); ok || wait != time.Minute {
		t.Fatal("more than the capacity must be refused")
	}
	_, _ = l.Take("a", 9)
	for range 2 {
		if ok, _ := l.Check("a", 1); !ok {
			t.Fatal("Check took a unit")
		}
	}
	if ok, wait := l.Check("a", 2); ok || wait <= 0 {
		t.Fatalf("got %v %v", ok, wait)
	}
}
