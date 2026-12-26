package worker

import (
	"context"
	"errors"
	"strings"
	"time"

	"github.com/AmarnathCKR/continuity-os/services/internal/platform/postgres"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
)

// Role is the only role the worker may run as (ADR-0008, section 5).
const Role = "continuityos_worker"

// consumer names this projection in processed_events. It is not the consumer group: a worker that joins another group
// reads the stream again, and must still know every event it has counted.
const consumer = "correlation-projector"

const connectTimeout = 5 * time.Second

// connect opens the worker's one connection and checks its session.
func connect(ctx context.Context, databaseURL string) (*pgx.Conn, error) {
	ctx, cancel := context.WithTimeout(ctx, connectTimeout)
	defer cancel()
	conn, err := pgx.Connect(ctx, databaseURL)
	if err != nil {
		return nil, err
	}
	if err = postgres.CheckRole(ctx, conn, Role); err == nil {
		err = checkGrants(ctx, conn)
	}
	if err != nil {
		closeConn(conn)
		return nil, err
	}
	return conn, nil
}

func closeConn(conn *pgx.Conn) {
	ctx, cancel := context.WithTimeout(context.Background(), connectTimeout)
	defer cancel()
	_ = conn.Close(ctx)
}

// needed is every privilege the worker's statements use. PostgreSQL reports a missing one with the same code as a
// refusal by row-level security, 42501, which condemns a message. So a mistake in the grants must be found first, or it
// would send every message to the dead-letter topic.
var needed = []struct{ table, privilege, columns string }{
	{"event_inbox", "SELECT", "id tenant_id project_id system_id environment_id service_id event_id source type " +
		"event_time received_at correlation_id causation_id traceparent"},
	{"processed_events", "SELECT", "consumer tenant_id record_id"},
	{"processed_events", "INSERT", "consumer tenant_id record_id"},
	{"correlation_summaries", "SELECT", "tenant_id environment_id correlation_id first_event_time last_event_time " +
		"event_count latest_record_id latest_type"},
	{"correlation_summaries", "INSERT", "tenant_id environment_id correlation_id first_event_time last_event_time " +
		"event_count latest_record_id latest_type"},
	{"correlation_summaries", "UPDATE", "first_event_time last_event_time event_count latest_record_id latest_type updated_at"},
	{"consumer_attempts", "SELECT", "consumer consumer_group topic kafka_partition committed_offset attempts"},
	{"consumer_attempts", "INSERT", "consumer consumer_group topic kafka_partition committed_offset attempts"},
	{"consumer_attempts", "UPDATE", "committed_offset attempts updated_at"},
}

const missingGrants = `
SELECT coalesce(array_agg(n.privilege || ' on ' || n.table_name || '.' || n.column_name ORDER BY n.position), '{}')
FROM unnest($1::text[], $2::text[], $3::text[]) WITH ORDINALITY AS n (table_name, privilege, column_name, position)
WHERE NOT has_column_privilege('continuityos.' || n.table_name, n.column_name, n.privilege)`

// checkGrants refuses a session that lacks a privilege the worker needs.
func checkGrants(ctx context.Context, conn *pgx.Conn) error {
	var tables, privileges, columns []string
	for _, n := range needed {
		for column := range strings.FieldsSeq(n.columns) {
			tables, privileges, columns = append(tables, n.table), append(privileges, n.privilege), append(columns, column)
		}
	}
	var missing []string
	var mapped bool
	err := conn.QueryRow(ctx, missingGrants, tables, privileges, columns).Scan(&missing)
	if err == nil {
		// The database's restrictive policies let each role write only under the name it maps the role to. A
		// different name here would have every message refused, and so dead-lettered (ADR-0014, section 12).
		err = conn.QueryRow(ctx, `SELECT continuityos.current_consumer() IS NOT DISTINCT FROM $1`, consumer).Scan(&mapped)
	}
	if code := sqlState(err); code == "42P01" || code == "42703" || code == "42883" {
		return &postgres.UnsafeSessionError{Problems: []string{"the event tables are not those of this version; run `make migrate`"}}
	}
	if err != nil {
		return err
	}
	if len(missing) > 0 {
		return &postgres.UnsafeSessionError{Problems: []string{"the role lacks " + strings.Join(missing, ", ") + "; run `make migrate`"}}
	}
	if !mapped {
		return &postgres.UnsafeSessionError{Problems: []string{"the database does not let this role write as " + consumer}}
	}
	return nil
}

func sqlState(err error) string {
	var pgErr *pgconn.PgError
	if errors.As(err, &pgErr) {
		return pgErr.Code
	}
	return ""
}

// countStart adds one to the starts at this offset, or begins at one for another offset, or if fresh. Each consumer
// has its own rows, and the database lets each role write only its own (ADR-0014, section 12).
const countStart = `
INSERT INTO continuityos.consumer_attempts AS a (consumer, consumer_group, topic, kafka_partition, committed_offset,
  attempts)
VALUES ($6, $1, $2, $3, $4, 1)
ON CONFLICT (consumer, consumer_group, topic, kafka_partition) DO UPDATE SET
  attempts = CASE WHEN a.committed_offset = excluded.committed_offset AND NOT $5 THEN a.attempts + 1 ELSE 1 END,
  committed_offset = excluded.committed_offset, updated_at = now()
RETURNING attempts`

// resetStarts notes that the message at this offset crashes nothing.
const resetStarts = `
UPDATE continuityos.consumer_attempts SET attempts = 0, updated_at = now()
WHERE consumer = $5 AND consumer_group = $1 AND topic = $2 AND kafka_partition = $3 AND committed_offset = $4`

const readStored = `
SELECT id::text, tenant_id::text, project_id::text, system_id::text, environment_id::text,
  coalesce(service_id::text, ''), event_id, source, type, event_time, received_at, correlation_id,
  coalesce(causation_id, ''), coalesce(traceparent, '')
FROM continuityos.event_inbox WHERE tenant_id = $1 AND id = $2`

const recordProcessed = `
INSERT INTO continuityos.processed_events (consumer, tenant_id, record_id) VALUES ($1, $2, $3)
ON CONFLICT (consumer, tenant_id, record_id) DO NOTHING`

// project adds the stored event to its correlation's summary. Minimum, maximum and count give the same row in any
// order; of two events at the same time, the one with the higher record ID is the latest.
const project = `
INSERT INTO continuityos.correlation_summaries AS s (tenant_id, environment_id, correlation_id, first_event_time,
  last_event_time, event_count, latest_record_id, latest_type)
SELECT tenant_id, environment_id, correlation_id, event_time, event_time, 1, id, type
FROM continuityos.event_inbox WHERE tenant_id = $1 AND id = $2
ON CONFLICT (tenant_id, environment_id, correlation_id) DO UPDATE SET
  first_event_time = least(s.first_event_time, excluded.first_event_time),
  last_event_time = greatest(s.last_event_time, excluded.last_event_time),
  event_count = s.event_count + 1,
  latest_record_id = CASE WHEN (excluded.last_event_time, excluded.latest_record_id) > (s.last_event_time, s.latest_record_id)
    THEN excluded.latest_record_id ELSE s.latest_record_id END,
  latest_type = CASE WHEN (excluded.last_event_time, excluded.latest_record_id) > (s.last_event_time, s.latest_record_id)
    THEN excluded.latest_type ELSE s.latest_type END,
  updated_at = now()`

// apply records one message and projects its event, in one transaction. applied is false for a repeat, which changes
// nothing. Every value it writes comes from the stored event.
func (w *worker) apply(ctx context.Context, m Message, v value) (e stored, applied bool, err error) {
	err = pgx.BeginFunc(ctx, w.conn, func(tx pgx.Tx) error {
		// From here, row-level security hides every other organization's rows.
		if _, err := tx.Exec(ctx, "SELECT set_config('app.tenant_id', $1, true)", v.TenantID); err != nil {
			return err
		}
		err := tx.QueryRow(ctx, readStored, v.TenantID, v.RecordID).Scan(&e.RecordID, &e.TenantID, &e.ProjectID,
			&e.SystemID, &e.EnvironmentID, &e.ServiceID, &e.EventID, &e.Source, &e.Type, &e.EventTime, &e.ReceivedAt,
			&e.CorrelationID, &e.CausationID, &e.Traceparent)
		if errors.Is(err, pgx.ErrNoRows) {
			return &permanentError{Reason: ReasonUnknownRecord, Text: "the organization has no such event"}
		}
		if err != nil {
			return err
		}
		if names := v.differences(e); len(names) > 0 {
			return &permanentError{Reason: ReasonMismatch, Text: "the stored event has another " + strings.Join(names, ", ")}
		}
		inserted, err := tx.Exec(ctx, recordProcessed, consumer, e.TenantID, e.RecordID)
		if err != nil {
			return err
		}
		if applied = inserted.RowsAffected() == 1; applied {
			if _, err := tx.Exec(ctx, project, e.TenantID, e.RecordID); err != nil {
				return err
			}
		}
		if m.First {
			_, err = tx.Exec(ctx, resetStarts, w.cfg.ConsumerGroup, w.cfg.EventsTopic, m.Partition, m.Offset, consumer)
		}
		return err
	})
	return e, applied && err == nil, err
}
