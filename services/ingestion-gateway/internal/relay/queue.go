package relay

import (
	"context"
	"errors"
	"fmt"
	"strconv"
	"time"

	"github.com/AmarnathCKR/continuity-os/services/ingestion-gateway/internal/database"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
)

// Role is the only role the relay may run as (ADR-0008, section 5).
const Role = "continuityos_relay"

const (
	// The role's transaction_timeout: no claim is held longer, even if Kafka hangs.
	longestTransaction = 15 * time.Second
	// What a claim needs besides the wait for Kafka.
	transactionMargin = 2 * time.Second
	connectTimeout    = 5 * time.Second
	queryTimeout      = 5 * time.Second
	// The longest count of the backlog.
	backlogTimeout = 2 * time.Second
)

// connect opens the relay's one connection and checks its session. The leadership lock and every claim use it,
// so a relay that loses its connection loses both together, and two relays never publish at once.
func connect(ctx context.Context, databaseURL string, produceTimeout time.Duration) (*pgx.Conn, error) {
	ctx, cancel := context.WithTimeout(ctx, connectTimeout)
	defer cancel()
	conn, err := pgx.Connect(ctx, databaseURL)
	if err != nil {
		return nil, err
	}
	least := (produceTimeout + transactionMargin).Milliseconds()
	most := longestTransaction.Milliseconds()
	err = database.CheckRole(ctx, conn, Role, database.Setting{
		Name: "transaction_timeout",
		Want: fmt.Sprintf("from %d to %d", least, most),
		Valid: func(value string) bool {
			n, err := strconv.ParseInt(value, 10, 64)
			return err == nil && n >= least && n <= most
		},
	})
	if err != nil {
		closeConn(conn)
		return nil, err
	}
	return conn, nil
}

// closeConn ends the session, which releases the leadership lock.
func closeConn(conn *pgx.Conn) {
	ctx, cancel := context.WithTimeout(context.Background(), queryTimeout)
	defer cancel()
	_ = conn.Close(ctx)
}

// Advisory lock class 1 is the relay's leadership; class 2 is credentials (ADR-0008, section 2).
const tryLeadership = `SELECT pg_try_advisory_lock(1, 0)`

func lead(ctx context.Context, conn *pgx.Conn) (bool, error) {
	ctx, cancel := context.WithTimeout(ctx, queryTimeout)
	defer cancel()
	var leading bool
	err := conn.QueryRow(ctx, tryLeadership).Scan(&leading)
	return leading, err
}

// claimRows locks the next rows. The lock names the queue alone: the relay may not lock events. Rows that failed
// come after those that did not, so they cannot hold up the queue.
const claimRows = `
SELECT q.record_id::text, q.tenant_id::text, e.project_id::text, e.system_id::text, e.environment_id::text,
  coalesce(e.service_id::text, ''), e.event_id, e.source, e.type, e.event_time, e.received_at,
  e.correlation_id, coalesce(e.causation_id, ''), coalesce(e.traceparent, '')
FROM continuityos.event_outbox AS q
JOIN continuityos.event_inbox AS e ON e.tenant_id = q.tenant_id AND e.id = q.record_id
WHERE q.parked_at IS NULL
ORDER BY q.publish_attempts, q.record_id
LIMIT $1
FOR UPDATE OF q SKIP LOCKED`

func claim(ctx context.Context, tx pgx.Tx, size int) ([]event, error) {
	rows, err := tx.Query(ctx, claimRows, size)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(row pgx.CollectableRow) (event, error) {
		var e event
		err := row.Scan(&e.RecordID, &e.TenantID, &e.ProjectID, &e.SystemID, &e.EnvironmentID, &e.ServiceID,
			&e.EventID, &e.Source, &e.Type, &e.EventTime, &e.ReceivedAt, &e.CorrelationID, &e.CausationID,
			&e.Traceparent)
		return e, err
	})
}

const (
	deletePublished = `DELETE FROM continuityos.event_outbox WHERE record_id = ANY ($1::uuid[])`
	countFailure    = `
UPDATE continuityos.event_outbox
SET publish_attempts = publish_attempts + 1,
  parked_at = CASE WHEN publish_attempts + 1 >= $2 THEN now() END
WHERE record_id = ANY ($1::uuid[])
RETURNING record_id::text, tenant_id::text, publish_attempts, parked_at IS NOT NULL`
)

// failure is a row whose own failure was counted.
type failure struct {
	RecordID, TenantID string
	Attempts           int
	Parked             bool
}

func countFailures(ctx context.Context, tx pgx.Tx, recordIDs []string, maxAttempts int) ([]failure, error) {
	rows, err := tx.Query(ctx, countFailure, recordIDs, maxAttempts)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, pgx.RowToStructByPos[failure])
}

// backlog is what waits in the queue.
type backlog struct {
	Waiting, Parked int64
	// Age of the oldest waiting row; zero if none.
	OldestSeconds float64
}

const readBacklog = `
SELECT count(*) FILTER (WHERE parked_at IS NULL), count(*) FILTER (WHERE parked_at IS NOT NULL),
  coalesce(greatest(0, extract(epoch FROM now() - min(created_at) FILTER (WHERE parked_at IS NULL))), 0)::float8
FROM continuityos.event_outbox`

// queryBacklog counts the queue, and gives up after limit. ok is false if it did: the count reads every row, so a
// very long queue can take too long, and must not keep the relay from draining it. PostgreSQL ends the query, not
// the context, so that the connection and its leadership survive.
func queryBacklog(ctx context.Context, conn *pgx.Conn, limit time.Duration) (b backlog, ok bool, err error) {
	ctx, cancel := context.WithTimeout(ctx, limit+queryTimeout)
	defer cancel()
	err = pgx.BeginFunc(ctx, conn, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, "SELECT set_config('statement_timeout', $1, true)",
			strconv.FormatInt(limit.Milliseconds(), 10)); err != nil {
			return err
		}
		return tx.QueryRow(ctx, readBacklog).Scan(&b.Waiting, &b.Parked, &b.OldestSeconds)
	})
	var pgErr *pgconn.PgError
	if errors.As(err, &pgErr) && pgErr.Code == "57014" {
		return backlog{}, false, nil
	}
	return b, err == nil, err
}
