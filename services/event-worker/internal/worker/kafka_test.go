//go:build integration && events

package worker

import (
	"context"
	"crypto/rand"
	"errors"
	"fmt"
	"maps"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/AmarnathCKR/continuity-os/services/event-worker/internal/config"
	"github.com/AmarnathCKR/continuity-os/services/internal/platform/testdb"
	"github.com/AmarnathCKR/continuity-os/services/internal/platform/testkafka"
	"github.com/AmarnathCKR/continuity-os/services/internal/platform/testkit"
	"github.com/twmb/franz-go/pkg/kerr"
	"github.com/twmb/franz-go/pkg/kgo"
	"github.com/twmb/franz-go/pkg/kmsg"
)

// These tests need the Kafka of `make events-up`. `make test-events` runs them; CI does not (ADR-0007, section 10).
// Each uses topics and a consumer group of its own.

// A crashed worker's partitions wait this long, the least that Kafka allows.
const testSession = 6 * time.Second

// Longer than one request to Kafka may take, so that waiting for a rebalance is not taken for an outage.
const testRebalance = kafkaTimeout + 7*time.Second

// kafka is one test's topics and group.
type kafka struct {
	t                   *testing.T
	client              *kgo.Client
	events, dead, group string
}

func newKafka(t *testing.T) kafka {
	t.Helper()
	k := kafka{t: t, client: testkafka.Admin(t), group: "continuityos-test-" + testdb.Random(6)}
	// The limits of create-topics.sh.
	limits := map[string]string{"max.message.bytes": "1048588", "message.timestamp.type": "LogAppendTime"}
	k.events, k.dead = testkafka.NewTopic(t, 3, limits), testkafka.NewTopic(t, 1, limits)
	t.Cleanup(func() {
		// A worker that was killed, or stopped while it joined, stays in its group until its session ends.
		ctx, cancel := context.WithTimeout(context.Background(), sessionTimeout+10*time.Second)
		defer cancel()
		request := kmsg.NewDeleteGroupsRequest()
		request.Groups = []string{k.group}
		for {
			response, err := request.RequestWith(ctx, k.client)
			if err == nil {
				err = kerr.ErrorForCode(response.Groups[0].ErrorCode)
			}
			if err == nil || errors.Is(err, kerr.GroupIDNotFound) {
				return
			}
			if !errors.Is(err, kerr.NonEmptyGroup) || ctx.Err() != nil {
				t.Errorf("the group %s is left behind: %v", k.group, err)
				return
			}
			time.Sleep(200 * time.Millisecond)
		}
	})
	return k
}

func (k kafka) settings(databaseURL string, overrides ...string) func(string) (string, bool) {
	return workerSettings(databaseURL, append([]string{"KAFKA_BROKERS", testkafka.Address(), "KAFKA_CONSUMER_GROUP", k.group,
		"KAFKA_TOPIC_EVENTS", k.events, "KAFKA_TOPIC_DEAD_LETTER", k.dead}, overrides...)...)
}

func (k kafka) produce(records ...*kgo.Record) {
	k.t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), testkit.WaitLimit)
	defer cancel()
	if err := k.client.ProduceSync(ctx, records...).FirstErr(); err != nil {
		k.t.Fatal(err)
	}
}

func (k kafka) message(e stored) *kgo.Record {
	return &kgo.Record{Topic: k.events, Key: []byte(e.TenantID + ":" + e.CorrelationID), Value: encode(e.attributes())}
}

// letters reads the dead-letter topic from its start.
func (k kafka) letters() []*kgo.Record {
	k.t.Helper()
	client, err := kgo.NewClient(kgo.SeedBrokers(testkafka.Address()), kgo.ConsumeTopics(k.dead), kgo.FetchMaxWait(100*time.Millisecond),
		kgo.ConsumeResetOffset(kgo.NewOffset().AtStart()))
	if err != nil {
		k.t.Fatal(err)
	}
	defer client.Close()
	var records []*kgo.Record
	for {
		ctx, cancel := context.WithTimeout(context.Background(), 1500*time.Millisecond)
		fetches := client.PollFetches(ctx)
		cancel()
		if fetches.NumRecords() == 0 {
			return records
		}
		records = append(records, fetches.Records()...)
	}
}

func header(r *kgo.Record, key string) string {
	for _, h := range r.Headers {
		if h.Key == key {
			return string(h.Value)
		}
	}
	return ""
}

// open is Kafka's stream with short waits, and optionally another way to the broker.
func open(dial func(context.Context, string, string) (net.Conn, error)) func(context.Context, config.Config) (Stream, error) {
	return func(ctx context.Context, cfg config.Config) (Stream, error) {
		return OpenKafka(ctx, cfg, KafkaOptions{Dial: dial, SessionTimeout: testSession, RebalanceTimeout: testRebalance})
	}
}

func gauge(r *running, t *testing.T, name string) (total int64, partitions int) {
	for key, value := range r.metrics(t).gauges {
		if strings.HasPrefix(key, name) {
			total += value
			partitions++
		}
	}
	return total, partitions
}

// caughtUp tells whether the worker reads all three partitions and has committed every message on them.
func caughtUp(r *running, t *testing.T) bool {
	lag, partitions := gauge(r, t, "continuity_consumer_group_lag_messages")
	return partitions == 3 && lag == 0
}

var buildWorker = sync.OnceValues(func() (string, error) {
	directory, err := os.MkdirTemp("", "worker-test-")
	if err != nil {
		return "", err
	}
	path := filepath.Join(directory, "worker")
	output, err := exec.Command("go", "build", "-o", path, "../../cmd/worker").CombinedOutput()
	if err != nil {
		return "", errors.New(string(output))
	}
	return path, nil
})

func TestMain(m *testing.M) {
	code := m.Run()
	if path, err := buildWorker(); err == nil {
		_ = os.RemoveAll(filepath.Dir(path))
	}
	os.Exit(code)
}

// process is the real program.
type process struct {
	cmd  *exec.Cmd
	logs *testkit.Buffer
}

func startProcess(t *testing.T, lookup func(string) (string, bool)) *process {
	t.Helper()
	path, err := buildWorker()
	if err != nil {
		t.Fatal(err)
	}
	p := &process{cmd: exec.Command(path), logs: &testkit.Buffer{}}
	for _, name := range config.Keys() {
		value, _ := lookup(name)
		p.cmd.Env = append(p.cmd.Env, name+"="+value)
	}
	p.cmd.Stdout, p.cmd.Stderr = p.logs, p.logs
	if err := p.cmd.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		p.kill()
		if t.Failed() {
			t.Logf("logs of a worker\n%s", p.logs)
		}
	})
	return p
}

// kill ends the process with SIGKILL, so it cannot clean up anything.
func (p *process) kill() {
	_ = p.cmd.Process.Kill()
	_ = p.cmd.Wait()
}

// interrupt stops the process cleanly.
func (p *process) interrupt(t *testing.T) {
	t.Helper()
	if err := p.cmd.Process.Signal(os.Interrupt); err != nil {
		t.Fatal(err)
	}
	if err := p.cmd.Wait(); err != nil {
		t.Errorf("%v\n%s", err, p.logs)
	}
}

// The real program, killed twice while it works, counts every event once. Then it stops cleanly.
func TestKafkaEventsCountOnceAlthoughTheWorkerIsKilled(t *testing.T) {
	db, _ := setUp(t)
	k := newKafka(t)
	a, b := newTenant(t, db), newTenant(t, db)
	want := map[string]int{}
	var records []*kgo.Record
	for i := range 300 {
		correlation := fmt.Sprintf("c-%d", i%20)
		p := a
		if i%3 == 0 {
			p = b
		}
		want[p.TenantID+correlation]++
		m := k.message(p.event(t, correlation))
		records = append(records, m)
		if i%10 == 0 {
			// The relay repeats a message when it crashes.
			again := *m
			records = append(records, &again)
		}
	}
	k.produce(records...)
	total := func() int { return a.processed(t) + b.processed(t) }
	for _, enough := range []int{30, 120} {
		p := startProcess(t, k.settings(db.WorkerURL))
		testkit.EventuallyWithin(t, time.Minute, "part of the events", func() bool { return total() >= enough })
		p.kill()
	}
	if total() == 300 {
		t.Fatal("the worker was too fast: it was never killed while it worked")
	}
	p := startProcess(t, k.settings(db.WorkerURL))
	testkit.EventuallyWithin(t, time.Minute, "every event", func() bool { return total() == 300 })
	got := map[string]int{}
	for _, tenant := range []tenant{a, b} {
		for correlation, s := range tenant.summaries(t) {
			got[tenant.TenantID+correlation] = s.Count
		}
	}
	if !maps.Equal(got, want) {
		t.Errorf("got  %v\nwant %v", got, want)
	}
	p.interrupt(t)
	if letters := k.letters(); len(letters) != 0 {
		t.Errorf("%d dead letters", len(letters))
	}
}

// halting is Kafka's stream, on which the worker crashes instead of committing the offset, once.
type halting struct {
	Stream
	once *sync.Once
}

func (h halting) Commit(ctx context.Context, m Message) error {
	h.once.Do(crash)
	return h.Stream.Commit(ctx, m)
}

func TestKafkaRepeatsAMessageWhoseOffsetWasNotCommitted(t *testing.T) {
	db, _ := setUp(t)
	k := newKafka(t)
	a := newTenant(t, db)
	k.produce(k.message(a.event(t, "c")))
	var once sync.Once
	first := start(t, Options{Lookup: k.settings(db.WorkerURL), Open: func(ctx context.Context, cfg config.Config) (Stream, error) {
		s, err := open(nil)(ctx, cfg)
		return halting{s, &once}, err
	}})
	_ = first.wait(t)
	if a.count(t, "c") != 1 {
		t.Fatalf("summaries %v", a.summaries(t))
	}
	second := start(t, Options{Lookup: k.settings(db.WorkerURL), Open: open(nil)})
	eventually(t, "the repeat", func() bool { return strings.Contains(second.logs.String(), `"repeat":true`) && caughtUp(second, t) })
	if a.count(t, "c") != 1 || a.processed(t) != 1 {
		t.Errorf("summaries %v", a.summaries(t))
	}
}

// The real program dies on the same message at every start. That message, not the good ones before it on its partition,
// is dead-lettered.
func TestKafkaCrashLoopEndsAtTheMessageThatCausesIt(t *testing.T) {
	db, _ := setUp(t)
	k := newKafka(t)
	a := newTenant(t, db)
	poison := a.event(t, "c")
	// One correlation, so one partition.
	k.produce(k.message(a.event(t, "c")), k.message(a.event(t, "c")), k.message(poison), k.message(a.event(t, "c")))
	remove := fault(t, db, poison, "PERFORM pg_sleep(60)")
	settings := k.settings(db.WorkerURL, "WORKER_MAX_ATTEMPTS", "2")
	// The first crash is not counted, because that start was at another message.
	for n := range 3 {
		p := startProcess(t, settings)
		testkit.EventuallyWithin(t, time.Minute, fmt.Sprintf("start %d to reach the message", n+1), func() bool {
			var sleeping int
			db.QueryRow(t, `SELECT count(*) FROM pg_stat_activity WHERE usename = 'continuityos_worker'
AND datname = current_database() AND wait_event = 'PgSleep'`, []any{&sleeping})
			return sleeping == 1
		})
		p.kill()
		// PostgreSQL does not notice until the statement ends.
		db.Exec(t, `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename = 'continuityos_worker' AND datname = current_database()`)
		eventually(t, "the session to end", func() bool {
			var sessions int
			db.QueryRow(t, `SELECT count(*) FROM pg_stat_activity WHERE usename = 'continuityos_worker' AND datname = current_database()`, []any{&sessions})
			return sessions == 0
		})
	}
	last := startProcess(t, settings)
	testkit.EventuallyWithin(t, time.Minute, "the good messages", func() bool { return a.processed(t) == 3 })
	letters := k.letters()
	if len(letters) != 1 || header(letters[0], headerReason) != ReasonCrashLoop || header(letters[0], headerOffset) != "2" ||
		!strings.Contains(string(letters[0].Value), poison.RecordID) {
		t.Fatalf("%d dead letters %v", len(letters), letters)
	}
	remove()
	if a.count(t, "c") != 3 {
		t.Errorf("summaries %v", a.summaries(t))
	}
	last.interrupt(t)
}

// Kafka keeps a dead letter's key, value and headers. A message that fills its own topic's limit leaves no room for the
// headers, and must not hold up its partition.
func TestKafkaHoldsTheDeadLetters(t *testing.T) {
	db, _ := setUp(t)
	k := newKafka(t)
	a := newTenant(t, db)
	// Random, so that compression does not help.
	large := make([]byte, 1_048_450)
	_, _ = rand.Read(large)
	key := []byte("same-partition")
	good := k.message(a.event(t, "c"))
	good.Key = key
	unlimited, err := kgo.NewClient(kgo.SeedBrokers(testkafka.Address()), kgo.ProducerBatchMaxBytes(2_000_000))
	if err != nil {
		t.Fatal(err)
	}
	defer unlimited.Close()
	k.produce(&kgo.Record{Topic: k.events, Key: key, Value: []byte("bad")})
	ctx, cancel := context.WithTimeout(context.Background(), testkit.WaitLimit)
	defer cancel()
	if err := unlimited.ProduceSync(ctx, &kgo.Record{Topic: k.events, Key: key, Value: large}).FirstErr(); err != nil {
		t.Fatal(err)
	}
	k.produce(good)
	r := start(t, Options{Lookup: k.settings(db.WorkerURL), Open: open(nil)})
	eventually(t, "every message", func() bool { return a.count(t, "c") == 1 && caughtUp(r, t) })
	eventually(t, "the dead letters in the metrics", func() bool {
		n, _ := gauge(r, t, "continuity_dead_letter_events")
		return n == 2
	})
	letters := k.letters()
	if len(letters) != 2 {
		t.Fatalf("%d dead letters", len(letters))
	}
	if l := letters[0]; string(l.Key) != string(key) || string(l.Value) != "bad" || header(l, headerReason) != ReasonInvalid ||
		header(l, headerTopic) != k.events || header(l, headerGroup) != k.group || header(l, headerOffset) != "0" {
		t.Errorf("first %+v", l)
	}
	if l := letters[1]; l.Key != nil || l.Value != nil || header(l, headerOmitted) != fmt.Sprint(len(key)+len(large)) || header(l, headerOffset) != "1" {
		t.Errorf("second: headers %v, %d bytes", l.Headers, len(l.Value))
	}
}

// A small batch can expand to any size. It becomes one dead letter, and the messages around it count.
func TestKafkaBatchThatExpandsTooMuchIsSkipped(t *testing.T) {
	db, _ := setUp(t)
	k := newKafka(t)
	a := newTenant(t, db)
	key := []byte("same-partition")
	good := func() *kgo.Record { m := k.message(a.event(t, "c")); m.Key = key; return m }
	large, err := kgo.NewClient(kgo.SeedBrokers(testkafka.Address()), kgo.ProducerBatchMaxBytes(20<<20), kgo.ProducerLinger(50*time.Millisecond),
		kgo.ProducerBatchCompression(kgo.ZstdCompression()))
	if err != nil {
		t.Fatal(err)
	}
	defer large.Close()
	k.produce(good())
	ctx, cancel := context.WithTimeout(context.Background(), testkit.WaitLimit)
	defer cancel()
	zeros := func() *kgo.Record { return &kgo.Record{Topic: k.events, Key: key, Value: make([]byte, 3<<20)} }
	if err := large.ProduceSync(ctx, zeros(), zeros()).FirstErr(); err != nil {
		t.Fatal(err)
	}
	k.produce(good())
	r := start(t, Options{Lookup: k.settings(db.WorkerURL), Open: open(nil)})
	eventually(t, "the messages around it", func() bool { return a.count(t, "c") == 2 && caughtUp(r, t) })
	letters := k.letters()
	if len(letters) != 1 || header(letters[0], headerReason) != ReasonInvalid || header(letters[0], headerOffset) != "1" ||
		!strings.Contains(header(letters[0], headerMessage), "up to offset 2,") || letters[0].Value != nil {
		t.Errorf("%d dead letters %v", len(letters), letters)
	}
}

// The lag comes from Kafka: it counts messages before the group ever committed, while the worker is stuck, and after it
// has moved on.
func TestKafkaLagIsMeasured(t *testing.T) {
	db, _ := setUp(t)
	k := newKafka(t)
	a := newTenant(t, db)
	stuck := a.event(t, "c")
	k.produce(k.message(a.event(t, "c")), k.message(stuck), k.message(a.event(t, "c")), k.message(a.event(t, "c")))
	remove := fault(t, db, stuck, raise("53300"))
	r := start(t, Options{Lookup: k.settings(db.WorkerURL), Open: open(nil)})
	eventually(t, "three messages behind", func() bool {
		lag, partitions := gauge(r, t, "continuity_consumer_group_lag_messages")
		return partitions == 3 && lag == 3 && a.processed(t) == 1
	})
	k.produce(k.message(a.event(t, "c")))
	eventually(t, "four messages behind", func() bool {
		lag, _ := gauge(r, t, "continuity_consumer_group_lag_messages")
		return lag == 4
	})
	remove()
	eventually(t, "no lag", func() bool { return caughtUp(r, t) })
	if lags := r.metrics(t).lags; lags.Count != 5 || a.count(t, "c") != 5 {
		t.Errorf("%d lags, summaries %v", lags.Count, a.summaries(t))
	}
}

// Workers share the partitions, and take over from one that leaves. Nothing is counted twice or blamed.
func TestKafkaGivesPartitionsToAnotherWorker(t *testing.T) {
	db, _ := setUp(t)
	k := newKafka(t)
	a := newTenant(t, db)
	publish := func() {
		for i := range 60 {
			k.produce(k.message(a.event(t, fmt.Sprintf("c-%d", i%12))))
		}
	}
	partitions := func(r *running) int {
		_, n := gauge(r, t, "continuity_consumer_group_lag_messages")
		return n
	}
	first := start(t, Options{Lookup: k.settings(db.WorkerURL), Open: open(nil)})
	eventually(t, "the first worker to read every partition", func() bool { return partitions(first) == 3 })
	second := start(t, Options{Lookup: k.settings(db.WorkerURL), Open: open(nil)})
	publish()
	eventually(t, "both workers to read", func() bool {
		return partitions(first) > 0 && partitions(second) > 0 && partitions(first)+partitions(second) == 3
	})
	publish()
	if err := first.stop(t); err != nil {
		t.Fatal(err)
	}
	publish()
	eventually(t, "the second worker alone", func() bool { return caughtUp(second, t) })
	total := 0
	for _, s := range a.summaries(t) {
		total += s.Count
	}
	if total != 180 || a.processed(t) != 180 || len(k.letters()) != 0 {
		t.Errorf("%d counted, %d processed, %d dead letters", total, a.processed(t), len(k.letters()))
	}
}

// One worker is stuck on a message for a while, and another joins the group meanwhile. The new one can stop at once,
// and a third, whose partitions are fine, waits for the rebalance rather than taking it for an outage.
func TestKafkaWorkerThatIsStuckDoesNotDisturbTheOthers(t *testing.T) {
	db, _ := setUp(t)
	k := newKafka(t)
	a := newTenant(t, db)
	run := func() *running { return start(t, Options{Lookup: k.settings(db.WorkerURL), Open: open(nil)}) }
	reads := func(r *running) (partitions []int32) {
		for name := range r.metrics(t).gauges {
			var partition int32
			if _, err := fmt.Sscanf(name, "continuity_consumer_group_lag_messages %d", &partition); err == nil {
				partitions = append(partitions, partition)
			}
		}
		return partitions
	}
	stuck, fine := run(), run()
	eventually(t, "both workers to read", func() bool {
		return len(reads(stuck)) > 0 && len(reads(fine)) > 0 && len(reads(stuck))+len(reads(fine)) == 3
	})
	exact, err := kgo.NewClient(kgo.SeedBrokers(testkafka.Address()), kgo.RecordPartitioner(kgo.ManualPartitioner()))
	if err != nil {
		t.Fatal(err)
	}
	defer exact.Close()
	send := func(partition int32, e stored) {
		m := k.message(e)
		m.Partition = partition
		if err := exact.ProduceSync(context.Background(), m).FirstErr(); err != nil {
			t.Fatal(err)
		}
	}
	bad := a.event(t, "bad")
	remove := fault(t, db, bad, raise("53300"))
	partition := reads(fine)[0]
	send(reads(stuck)[0], bad)
	eventually(t, "the first worker to be stuck", func() bool { return strings.Contains(stuck.logs.String(), "the database is unavailable") })

	joining := run()
	eventually(t, "the third worker to join", func() bool { return strings.Contains(joining.logs.String(), "reading the stream") })
	// Its join waits for the stuck worker. So do the second worker's commits, once it has noticed.
	began := time.Now()
	const sent = 20
	for range sent {
		send(partition, a.event(t, "fine"))
		time.Sleep(100 * time.Millisecond)
	}
	if a.count(t, "fine") == sent {
		t.Fatal("no commit waited for the rebalance, so this test shows nothing")
	}
	stopping := time.Now()
	if err := joining.stop(t); err != nil {
		t.Fatal(err)
	}
	if took := time.Since(stopping); took > leaveTimeout+time.Second {
		t.Errorf("stopping took %s", took)
	}
	// Longer than one request to Kafka may take, and less than Kafka waits for the stuck worker.
	time.Sleep(time.Until(began.Add(kafkaTimeout + 3*time.Second)))
	remove()
	testkit.EventuallyWithin(t, time.Minute, "every message", func() bool { return a.count(t, "fine") == sent && a.count(t, "bad") == 1 })
	if strings.Contains(fine.logs.String(), "the stream failed") {
		t.Error("the second worker took the rebalance for an outage")
	}
	if len(k.letters()) != 0 {
		t.Errorf("dead letters %v", k.letters())
	}
}

// network is the way to the broker, which a test can cut: open connections end and new ones are refused.
type network struct {
	mu    sync.Mutex
	down  bool
	conns []net.Conn
}

func (n *network) dial(ctx context.Context, protocol, address string) (net.Conn, error) {
	n.mu.Lock()
	defer n.mu.Unlock()
	if n.down {
		return nil, errors.New("connection refused")
	}
	conn, err := (&net.Dialer{}).DialContext(ctx, protocol, address)
	if err == nil {
		n.conns = append(n.conns, conn)
	}
	return conn, err
}

func (n *network) cut(down bool) {
	n.mu.Lock()
	defer n.mu.Unlock()
	n.down = down
	for _, conn := range n.conns {
		_ = conn.Close()
	}
	n.conns = nil
}

// Kafka goes away between a message's transaction and its offset. The worker waits for it, and nothing is lost, blamed or
// counted twice.
func TestKafkaOutageLosesNothing(t *testing.T) {
	db, _ := setUp(t)
	k := newKafka(t)
	a := newTenant(t, db)
	n := &network{}
	var cut atomic.Bool
	k.produce(k.message(a.event(t, "c")), k.message(a.event(t, "c")), k.message(a.event(t, "c")))
	r := start(t, Options{Lookup: k.settings(db.WorkerURL), Open: open(n.dial), before: func(m Message) {
		if m.Offset == 1 && !cut.Swap(true) {
			n.cut(true)
		}
	}})
	testkit.EventuallyWithin(t, time.Minute, "a failure in the log", func() bool { return strings.Contains(r.logs.String(), "the stream failed") })
	if a.processed(t) != 2 {
		t.Fatalf("%d processed", a.processed(t))
	}
	k.produce(k.message(a.event(t, "c")))
	n.cut(false)
	testkit.EventuallyWithin(t, time.Minute, "every message", func() bool { return a.processed(t) == 4 && caughtUp(r, t) })
	if a.count(t, "c") != 4 || len(k.letters()) != 0 {
		t.Errorf("summaries %v, %d dead letters", a.summaries(t), len(k.letters()))
	}
}

// A missing topic is an outage. The worker does not create it, and says which kind of failure it is.
func TestKafkaWithoutATopicIsAnOutage(t *testing.T) {
	db, _ := setUp(t)
	k := newKafka(t)
	missing := "continuityos-test-missing-" + testdb.Random(6)
	r := start(t, Options{Lookup: k.settings(db.WorkerURL, "KAFKA_TOPIC_DEAD_LETTER", missing), Open: open(nil)})
	eventually(t, "several failures", func() bool { return strings.Count(r.logs.String(), "UNKNOWN_TOPIC_OR_PARTITION") >= 3 })
	request := kmsg.NewMetadataRequest()
	wanted := kmsg.NewMetadataRequestTopic()
	wanted.Topic = &missing
	request.Topics = append(request.Topics, wanted)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	response, err := request.RequestWith(ctx, k.client)
	if err != nil {
		t.Fatal(err)
	}
	if code := kerr.ErrorForCode(response.Topics[0].ErrorCode); !errors.Is(code, kerr.UnknownTopicOrPartition) {
		t.Fatalf("the topic exists now: %v", code)
	}
}
