//go:build integration && events

package relay

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"maps"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/AmarnathCKR/continuity-os/services/internal/platform/testdb"
	"github.com/jackc/pgx/v5"
	"github.com/twmb/franz-go/pkg/kerr"
	"github.com/twmb/franz-go/pkg/kgo"
	"github.com/twmb/franz-go/pkg/kmsg"
)

// These tests need the Kafka of `make events-up`. `make test-events` runs them; CI does not (ADR-0007, section 10).
// Each uses a topic of its own, which it deletes.

func brokerAddress() string {
	if address := os.Getenv("TEST_KAFKA_BROKER"); address != "" {
		return address
	}
	return "127.0.0.1:9092"
}

func admin(t *testing.T) *kgo.Client {
	t.Helper()
	client, err := kgo.NewClient(kgo.SeedBrokers(brokerAddress()))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(client.Close)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if err := client.Ping(ctx); err != nil {
		t.Fatalf("Kafka does not answer at %s: run `make events-up`: %v", brokerAddress(), err)
	}
	return client
}

func newTopic(t *testing.T, configs map[string]string) string {
	t.Helper()
	client := admin(t)
	name := "continuityos-test-" + testdb.Random(6)
	topic := kmsg.NewCreateTopicsRequestTopic()
	topic.Topic, topic.NumPartitions, topic.ReplicationFactor = name, 3, 1
	for key, value := range configs {
		config := kmsg.NewCreateTopicsRequestTopicConfig()
		config.Name, config.Value = key, &value
		topic.Configs = append(topic.Configs, config)
	}
	request := kmsg.NewCreateTopicsRequest()
	request.Topics = append(request.Topics, topic)
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	response, err := request.RequestWith(ctx, client)
	if err == nil {
		err = kerr.ErrorForCode(response.Topics[0].ErrorCode)
	}
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		remove := kmsg.NewDeleteTopicsRequest()
		remove.TopicNames = []string{name}
		target := kmsg.NewDeleteTopicsRequestTopic()
		target.Topic = &name
		remove.Topics = append(remove.Topics, target)
		_, _ = remove.RequestWith(ctx, client)
	})
	return name
}

// consumer collects everything on a topic from its start.
type consumer struct {
	mu      sync.Mutex
	records []*kgo.Record
}

func consume(t *testing.T, topic string) *consumer {
	t.Helper()
	client, err := kgo.NewClient(kgo.SeedBrokers(brokerAddress()), kgo.ConsumeTopics(topic),
		kgo.ConsumeResetOffset(kgo.NewOffset().AtStart()))
	if err != nil {
		t.Fatal(err)
	}
	c := &consumer{}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		defer close(done)
		for ctx.Err() == nil {
			client.PollFetches(ctx).EachRecord(func(r *kgo.Record) {
				c.mu.Lock()
				defer c.mu.Unlock()
				c.records = append(c.records, r)
			})
		}
	}()
	t.Cleanup(func() { cancel(); <-done; client.Close() })
	return c
}

// counts returns how often each record ID is on the topic.
func (c *consumer) counts() map[string]int {
	c.mu.Lock()
	defer c.mu.Unlock()
	counts := map[string]int{}
	for _, r := range c.records {
		var value struct{ CosRecordID string }
		_ = json.Unmarshal(r.Value, &value)
		counts[value.CosRecordID]++
	}
	return counts
}

func once(ids []string) map[string]int {
	counts := map[string]int{}
	for _, id := range ids {
		counts[id] = 1
	}
	return counts
}

// relayProcess is the real program.
type relayProcess struct {
	cmd  *exec.Cmd
	logs *buffer
}

var buildRelay = sync.OnceValues(func() (string, error) {
	directory, err := os.MkdirTemp("", "relay-test-")
	if err != nil {
		return "", err
	}
	path := filepath.Join(directory, "relay")
	output, err := exec.Command("go", "build", "-o", path, "../../cmd/relay").CombinedOutput()
	if err != nil {
		return "", errors.New(string(output))
	}
	return path, nil
})

func TestMain(m *testing.M) {
	code := m.Run()
	if path, err := buildRelay(); err == nil {
		_ = os.RemoveAll(filepath.Dir(path))
	}
	os.Exit(code)
}

func startProcess(t *testing.T, databaseURL, topic string) *relayProcess {
	t.Helper()
	path, err := buildRelay()
	if err != nil {
		t.Fatal(err)
	}
	p := &relayProcess{cmd: exec.Command(path), logs: &buffer{}}
	lookup := relaySettings(databaseURL, "KAFKA_BROKERS", brokerAddress(), "KAFKA_TOPIC_EVENTS", topic)
	for _, name := range []string{"APP_ENV", "APP_VERSION", "LOG_LEVEL", "RELAY_DATABASE_URL", "RELAY_BATCH_SIZE",
		"RELAY_POLL_INTERVAL_MS", "RELAY_PRODUCE_TIMEOUT_MS", "RELAY_MAX_ATTEMPTS", "KAFKA_BROKERS", "KAFKA_CLIENT_ID",
		"KAFKA_TOPIC_EVENTS", "KAFKA_ACKS", "KAFKA_AUTO_CREATE_TOPICS"} {
		value, _ := lookup(name)
		p.cmd.Env = append(p.cmd.Env, name+"="+value)
	}
	p.cmd.Stdout, p.cmd.Stderr = p.logs, p.logs
	if err := p.cmd.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(p.kill)
	return p
}

// kill ends the process with SIGKILL, so it cannot clean up anything.
func (p *relayProcess) kill() {
	_ = p.cmd.Process.Kill()
	_ = p.cmd.Wait()
}

func TestKafkaReceivesEveryEventOnce(t *testing.T) {
	db := setUp(t)
	topic := newTopic(t, nil)
	c := consume(t, topic)
	a, b := newTenant(t, db), newTenant(t, db)
	var stored []string
	for i := range 40 {
		text := string(rune('a' + i%8))
		stored = append(stored, a.store(t, ordinary, text), b.store(t, ordinary, text))
	}
	p := startProcess(t, db.RelayURL, topic)
	eventually(t, "every event on the topic", func() bool { return maps.Equal(c.counts(), once(stored)) })
	eventually(t, "an empty queue", func() bool { return len(queue(t, db)) == 0 })

	partitions := map[string]map[int32]bool{}
	used := map[int32]bool{}
	for _, r := range c.records {
		key := string(r.Key)
		if partitions[key] == nil {
			partitions[key] = map[int32]bool{}
		}
		partitions[key][r.Partition], used[r.Partition] = true, true
		if strings.Contains(string(r.Value), "secret-") {
			t.Errorf("value %s", r.Value)
		}
		if len(r.Headers) != 1 || r.Headers[0].Key != "content-type" || string(r.Headers[0].Value) != contentType {
			t.Errorf("headers %v", r.Headers)
		}
	}
	// 16 keys: one organization's correlation stays on one partition, and the work is spread.
	if len(partitions) != 16 || len(used) < 2 {
		t.Errorf("%d keys on %d partitions", len(partitions), len(used))
	}
	for key, on := range partitions {
		if len(on) != 1 {
			t.Errorf("%s is on %d partitions", key, len(on))
		}
	}

	// SIGTERM stops it cleanly.
	if err := p.cmd.Process.Signal(os.Interrupt); err != nil {
		t.Fatal(err)
	}
	if err := p.cmd.Wait(); err != nil {
		t.Errorf("%v\n%s", err, p.logs)
	}
}

// Killing the relay between publishing and deleting gives a repeat on the stream and nothing lost.
func TestKafkaSeesARepeatWhenTheRelayIsKilled(t *testing.T) {
	db := setUp(t)
	topic := newTopic(t, nil)
	c := consume(t, topic)
	id := newTenant(t, db).store(t, ordinary, "x")
	conn, err := pgx.Connect(context.Background(), db.AdminURL)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close(context.Background())
	lock, err := conn.Begin(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	// It lets the relay claim rows and stops it from deleting them.
	if _, err := lock.Exec(context.Background(), "LOCK TABLE continuityos.event_outbox IN SHARE MODE"); err != nil {
		t.Fatal(err)
	}
	p := startProcess(t, db.RelayURL, topic)
	eventually(t, "the first message", func() bool { return c.counts()[id] == 1 })
	p.kill()
	if err := lock.Rollback(context.Background()); err != nil {
		t.Fatal(err)
	}
	if rows := queue(t, db); rows[id] != (queueRow{}) || len(rows) != 1 {
		t.Fatalf("the queue holds %v after the crash", rows)
	}
	startProcess(t, db.RelayURL, topic)
	eventually(t, "the repeat", func() bool { return c.counts()[id] == 2 })
	eventually(t, "an empty queue", func() bool { return len(queue(t, db)) == 0 })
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

// With Kafka away for longer than five polls, events are still stored, the backlog rises, and nothing is parked.
// Afterwards everything arrives.
func TestKafkaOutageLosesAndParksNothing(t *testing.T) {
	db := setUp(t)
	topic := newTopic(t, nil)
	c := consume(t, topic)
	a := newTenant(t, db)
	n := &network{}
	r := startRelay(t, relaySettings(db.RelayURL, "RELAY_PRODUCE_TIMEOUT_MS", "300"), func() (Publisher, error) {
		return NewKafkaPublisher([]string{brokerAddress()}, "test", topic, n.dial)
	})
	stored := []string{a.store(t, ordinary, "x")}
	eventually(t, "the first event", func() bool { return maps.Equal(c.counts(), once(stored)) })

	n.cut(true)
	for range 25 {
		stored = append(stored, a.store(t, ordinary, "x"))
	}
	eventually(t, "more failed claims than a row has attempts", func() bool {
		return strings.Count(r.logs.String(), "Kafka is unavailable") >= 7
	})
	rows := queue(t, db)
	if len(rows) != 25 {
		t.Fatalf("%d rows wait, want 25", len(rows))
	}
	for id, row := range rows {
		if row != (queueRow{}) {
			t.Errorf("%s: %+v", id, row)
		}
	}
	if g := r.gauges(t); g["continuity_outbox_waiting_events"] != 25 || g["continuity_outbox_parked_events"] != 0 {
		t.Errorf("gauges %v", g)
	}

	n.cut(false)
	eventually(t, "an empty queue", func() bool { return len(queue(t, db)) == 0 })
	eventually(t, "every event on the topic", func() bool {
		counts := c.counts()
		return len(counts) == len(stored) && !slices.ContainsFunc(stored, func(id string) bool { return counts[id] == 0 })
	})
}

// Kafka refuses a whole batch for one message that is too large. Only that row is blamed and parked.
func TestKafkaRefusesOneMessageAndTheRestAreDelivered(t *testing.T) {
	db := setUp(t)
	// Room for one ordinary message, but not for the large one, nor for a batch that holds it.
	topic := newTopic(t, map[string]string{"max.message.bytes": "900"})
	c := consume(t, topic)
	a := newTenant(t, db)
	// Random, so that compression does not help. The same key as the others, so that they share a batch.
	noise := make([]byte, 400)
	_, _ = rand.Read(noise)
	good := []string{a.store(t, ordinary, "x")}
	large := a.store(t, ordinary, "x")
	db.Exec(t, `UPDATE continuityos.event_inbox SET source = left($2, 256), causation_id = substr($2, 257, 128),
  event_id = right($2, 128) WHERE id = $1`, large, base64.RawURLEncoding.EncodeToString(noise))
	for range 8 {
		good = append(good, a.store(t, ordinary, "x"))
	}
	p := startProcess(t, db.RelayURL, topic)
	t.Cleanup(func() {
		if t.Failed() {
			t.Logf("queue %v, topic %v\n%s", queue(t, db), c.counts(), p.logs)
		}
	})
	want := map[string]queueRow{large: {Attempts: 5, Parked: true}}
	eventually(t, "one parked row", func() bool { return maps.Equal(queue(t, db), want) })
	eventually(t, "the rest on the topic", func() bool { return maps.Equal(c.counts(), once(good)) })
	if !strings.Contains(p.logs.String(), `"reason":"MESSAGE_TOO_LARGE"`) {
		t.Error("the log does not give Kafka's reason")
	}
}

// A missing topic is an outage, not the rows' fault, and the relay does not create it.
func TestKafkaWithoutTheTopicParksNothing(t *testing.T) {
	db := setUp(t)
	client := admin(t)
	id := newTenant(t, db).store(t, ordinary, "x")
	topic := "continuityos-test-missing-" + testdb.Random(6)
	r := startRelay(t, relaySettings(db.RelayURL, "RELAY_PRODUCE_TIMEOUT_MS", "500"), func() (Publisher, error) {
		return NewKafkaPublisher([]string{brokerAddress()}, "test", topic, nil)
	})
	eventually(t, "several failed claims", func() bool {
		return strings.Count(r.logs.String(), "Kafka is unavailable") >= 6
	})
	if rows := queue(t, db); rows[id] != (queueRow{}) || len(rows) != 1 {
		t.Fatalf("queue %v", rows)
	}
	request := kmsg.NewMetadataRequest()
	wanted := kmsg.NewMetadataRequestTopic()
	wanted.Topic = &topic
	request.Topics = append(request.Topics, wanted)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	response, err := request.RequestWith(ctx, client)
	if err != nil {
		t.Fatal(err)
	}
	if code := kerr.ErrorForCode(response.Topics[0].ErrorCode); !errors.Is(code, kerr.UnknownTopicOrPartition) {
		t.Fatalf("the topic exists now: %v", code)
	}
}
