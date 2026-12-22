-- Up Migration

-- Event ingestion tables (ADR-0007, section 4) and the grants of the ingestion roles (ADR-0008,
-- section 5). `make db-bootstrap` creates the roles before this runs.

-- Target for events, so that an event's system belongs to its project.
ALTER TABLE continuityos.systems
  ADD CONSTRAINT systems_tenant_id_project_id_id_key UNIQUE (tenant_id, project_id, id);

-- One row per accepted event. Never updated or deleted by any runtime role.
CREATE TABLE continuityos.event_inbox (
  -- The record ID, returned to producers and sent on the stream as `cosrecordid`.
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  tenant_id uuid NOT NULL REFERENCES continuityos.organizations (id),
  -- The credential's scope. The keys below tie project, system and environment together.
  project_id uuid NOT NULL,
  system_id uuid NOT NULL,
  environment_id uuid NOT NULL,
  service_id uuid,
  credential_id uuid NOT NULL,
  -- The CloudEvents `id`.
  event_id text NOT NULL CHECK (char_length(event_id) BETWEEN 1 AND 128),
  source text NOT NULL CHECK (char_length(source) BETWEEN 1 AND 256),
  type text NOT NULL CHECK (type ~ '^[a-z0-9._-]{1,128}$' AND strpos(type, '.') > 0),
  -- The producer's time in UTC, to the microsecond. The original text stays in the envelope.
  event_time timestamptz NOT NULL,
  -- Both set by the gateway, which measured them (ADR-0006, section 6). No defaults, so it cannot
  -- leave them out by mistake.
  received_at timestamptz NOT NULL,
  clock_skew boolean NOT NULL,
  correlation_id text NOT NULL CHECK (char_length(correlation_id) BETWEEN 1 AND 128),
  causation_id text CHECK (char_length(causation_id) BETWEEN 1 AND 128),
  -- W3C version 00. The relay sends it on; the trace ID is derived from it.
  traceparent text CHECK (traceparent ~ '^00-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}$'),
  trace_id text GENERATED ALWAYS AS (substr(traceparent, 4, 32)) STORED,
  -- A string; integers arrive as 10-digit, zero-padded text (ADR-0006, section 4).
  sequence text CHECK (char_length(sequence) BETWEEN 1 AND 128),
  content_hash text NOT NULL CHECK (content_hash ~ '^[0-9a-f]{64}$'),
  -- The normalized attributes without `data`, with `time` as the producer sent it.
  envelope jsonb NOT NULL CHECK (jsonb_typeof(envelope) = 'object' AND NOT envelope ? 'data'),
  data jsonb NOT NULL CHECK (jsonb_typeof(data) = 'object'),
  -- Identity (ADR-0006, section 5). "No service" is one value.
  CONSTRAINT event_inbox_identity
    UNIQUE NULLS NOT DISTINCT (tenant_id, environment_id, service_id, source, event_id),
  UNIQUE (tenant_id, id),
  -- Target for correlation summaries, whose latest event must be one of theirs.
  UNIQUE (tenant_id, environment_id, correlation_id, id),
  FOREIGN KEY (tenant_id, project_id, system_id)
    REFERENCES continuityos.systems (tenant_id, project_id, id),
  FOREIGN KEY (tenant_id, system_id, environment_id)
    REFERENCES continuityos.environments (tenant_id, system_id, id),
  -- The database, not only the gateway, keeps an event's service in its environment.
  FOREIGN KEY (tenant_id, service_id, environment_id)
    REFERENCES continuityos.service_environments (tenant_id, service_id, environment_id),
  -- The credential that accepted the event belongs to the event's environment.
  FOREIGN KEY (tenant_id, environment_id, credential_id)
    REFERENCES continuityos.agent_credentials (tenant_id, environment_id, id)
);
-- Specification section 12.3, plus what one credential sent (ADR-0007, section 4).
CREATE INDEX event_inbox_time ON continuityos.event_inbox (tenant_id, event_time DESC, id DESC);
CREATE INDEX event_inbox_correlation
  ON continuityos.event_inbox (tenant_id, correlation_id, event_time);
CREATE INDEX event_inbox_type ON continuityos.event_inbox (tenant_id, type, event_time DESC);
CREATE INDEX event_inbox_credential
  ON continuityos.event_inbox (tenant_id, credential_id, received_at);

-- Events not yet published. The relay deletes a row once Kafka confirms it.
CREATE TABLE continuityos.event_outbox (
  record_id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  publish_attempts integer NOT NULL DEFAULT 0 CHECK (publish_attempts >= 0),
  -- Set after RELAY_MAX_ATTEMPTS failures of the row's own; parked rows are skipped.
  parked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, record_id) REFERENCES continuityos.event_inbox (tenant_id, id)
);
-- The relay claims unparked rows by attempts, then ID (ADR-0007, section 5).
CREATE INDEX event_outbox_claim
  ON continuityos.event_outbox (publish_attempts, record_id) WHERE parked_at IS NULL;

-- Each message a consumer has handled, so a redelivery changes nothing.
CREATE TABLE continuityos.processed_events (
  consumer text NOT NULL CHECK (consumer ~ '^[a-z0-9]+(-[a-z0-9]+)*$' AND char_length(consumer) <= 63),
  tenant_id uuid NOT NULL,
  record_id uuid NOT NULL,
  processed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (consumer, tenant_id, record_id),
  FOREIGN KEY (tenant_id, record_id) REFERENCES continuityos.event_inbox (tenant_id, id)
);

-- One business transaction's events in an environment. Minimum, maximum and count, with ties in time
-- broken by record ID, so any delivery order gives the same row (ADR-0007, section 7).
CREATE TABLE continuityos.correlation_summaries (
  tenant_id uuid NOT NULL,
  environment_id uuid NOT NULL,
  correlation_id text NOT NULL CHECK (char_length(correlation_id) BETWEEN 1 AND 128),
  first_event_time timestamptz NOT NULL,
  last_event_time timestamptz NOT NULL,
  event_count bigint NOT NULL CHECK (event_count > 0),
  -- The latest event by time, then record ID.
  latest_record_id uuid NOT NULL,
  latest_type text NOT NULL CHECK (latest_type ~ '^[a-z0-9._-]{1,128}$' AND strpos(latest_type, '.') > 0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, environment_id, correlation_id),
  FOREIGN KEY (tenant_id, environment_id) REFERENCES continuityos.environments (tenant_id, id),
  FOREIGN KEY (tenant_id, environment_id, correlation_id, latest_record_id)
    REFERENCES continuityos.event_inbox (tenant_id, environment_id, correlation_id, id),
  CHECK (first_event_time <= last_event_time)
);
-- Correlations are listed by their latest event, newest first (ADR-0008, section 6). The record ID
-- breaks ties and is unique, so a page cursor never skips or repeats a correlation.
CREATE INDEX correlation_summaries_latest
  ON continuityos.correlation_summaries (tenant_id, last_event_time DESC, latest_record_id DESC);

-- How often processing started at a partition's committed offset after a restart or reassignment, to
-- dead-letter a message that keeps crashing the worker (ADR-0007, section 7). No tenant data. One row
-- per partition, because the worker cannot delete rows.
CREATE TABLE continuityos.consumer_attempts (
  consumer_group text NOT NULL CHECK (char_length(consumer_group) BETWEEN 1 AND 255),
  topic text NOT NULL CHECK (char_length(topic) BETWEEN 1 AND 249),
  kafka_partition integer NOT NULL CHECK (kafka_partition >= 0),
  committed_offset bigint NOT NULL CHECK (committed_offset >= 0),
  attempts integer NOT NULL CHECK (attempts >= 0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (consumer_group, topic, kafka_partition)
);

ALTER TABLE continuityos.event_inbox ENABLE ROW LEVEL SECURITY;
ALTER TABLE continuityos.event_inbox FORCE ROW LEVEL SECURITY;
ALTER TABLE continuityos.event_outbox ENABLE ROW LEVEL SECURITY;
ALTER TABLE continuityos.event_outbox FORCE ROW LEVEL SECURITY;
ALTER TABLE continuityos.processed_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE continuityos.processed_events FORCE ROW LEVEL SECURITY;
ALTER TABLE continuityos.correlation_summaries ENABLE ROW LEVEL SECURITY;
ALTER TABLE continuityos.correlation_summaries FORCE ROW LEVEL SECURITY;
ALTER TABLE continuityos.consumer_attempts ENABLE ROW LEVEL SECURITY;
ALTER TABLE continuityos.consumer_attempts FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON continuityos.event_inbox
  USING (tenant_id = continuityos.current_tenant_id());
CREATE POLICY tenant_isolation ON continuityos.event_outbox
  USING (tenant_id = continuityos.current_tenant_id());
CREATE POLICY tenant_isolation ON continuityos.processed_events
  USING (tenant_id = continuityos.current_tenant_id());
CREATE POLICY tenant_isolation ON continuityos.correlation_summaries
  USING (tenant_id = continuityos.current_tenant_id());

-- The one cross-tenant exception (ADR-0008, section 5): the relay reads every tenant's queue and event
-- attributes. Its grants below keep it from reading `data` or the envelope, inserting anything, or
-- changing an event or a queue row's tenant.
CREATE POLICY relay_reads_events ON continuityos.event_inbox FOR SELECT TO continuityos_relay
  USING (true);
CREATE POLICY relay_drains_queue ON continuityos.event_outbox TO continuityos_relay
  USING (true) WITH CHECK (true);

-- No tenant data, and only the worker uses it.
CREATE POLICY worker_only ON continuityos.consumer_attempts TO continuityos_worker
  USING (true) WITH CHECK (true);

-- Before the tenant is known, the gateway finds a credential by its token's hash only. Once the
-- transaction sets a tenant this policy matches nothing, and the tenant policy is for
-- continuityos_app alone, so the ingest role cannot list an organization's credentials.
CREATE POLICY by_agent_token_hash ON continuityos.agent_credentials FOR SELECT
  TO continuityos_ingest
  USING (
    continuityos.current_tenant_id() IS NULL
    AND token_hash = nullif(current_setting('app.agent_token_hash', true), '')
  );

-- Ingestion gateway. It faces the internet, so it reads only what finding duplicates needs, never
-- stored data, and cannot choose a record ID or a queue row's state.
GRANT SELECT (id, tenant_id, environment_id, service_id, scopes, expires_at, revoked_at, token_hash)
  ON continuityos.agent_credentials TO continuityos_ingest;
GRANT SELECT
  ON continuityos.projects, continuityos.systems, continuityos.environments,
    continuityos.services, continuityos.service_environments
  TO continuityos_ingest;
GRANT SELECT (id, tenant_id, environment_id, service_id, source, event_id, content_hash),
  INSERT (tenant_id, project_id, system_id, environment_id, service_id, credential_id, event_id,
    source, type, event_time, received_at, clock_skew, correlation_id, causation_id, traceparent,
    sequence, content_hash, envelope, data)
  ON continuityos.event_inbox TO continuityos_ingest;
GRANT INSERT (record_id, tenant_id) ON continuityos.event_outbox TO continuityos_ingest;

-- Outbox relay: attributes only.
GRANT SELECT (id, tenant_id, project_id, system_id, environment_id, service_id, event_id, source,
    type, event_time, received_at, correlation_id, causation_id, traceparent, trace_id)
  ON continuityos.event_inbox TO continuityos_relay;
GRANT SELECT, DELETE, UPDATE (publish_attempts, parked_at)
  ON continuityos.event_outbox TO continuityos_relay;

-- Event worker: the same attributes as the relay, which is what it compares and projects.
GRANT SELECT (id, tenant_id, project_id, system_id, environment_id, service_id, event_id, source,
    type, event_time, received_at, correlation_id, causation_id, traceparent, trace_id)
  ON continuityos.event_inbox TO continuityos_worker;
GRANT SELECT, INSERT ON continuityos.processed_events TO continuityos_worker;
GRANT SELECT, INSERT,
    UPDATE (first_event_time, last_event_time, event_count, latest_record_id, latest_type, updated_at)
  ON continuityos.correlation_summaries TO continuityos_worker;
GRANT SELECT, INSERT, UPDATE (committed_offset, attempts, updated_at)
  ON continuityos.consumer_attempts TO continuityos_worker;

-- Control API: reading events and summaries.
GRANT SELECT ON continuityos.event_inbox, continuityos.correlation_summaries TO continuityos_app;

-- Why this session's role must not run a service (ADR-0008, section 5). An empty array means none. The
-- Go services check themselves with it at startup, so they share one definition, and the catalog test
-- checks each role. It looks at the role the session logged in as and the current one, and at every
-- role either can become. Any such other role is a problem in itself, because it brings that role's
-- privileges, including the predefined pg_read_all_data or pg_execute_server_program. So is any of
-- these roles being a superuser, able to bypass row-level security, create roles or databases, or
-- replicate, owning the schema or anything in it, being able to create objects in the schema or
-- database, holding a grant on a protected setting (such as session_replication_role, which turns off
-- foreign keys and triggers), or being the migration role. The control API's startup query must
-- agree; a test compares them.
CREATE FUNCTION continuityos.role_problems() RETURNS text[]
  LANGUAGE sql STABLE
BEGIN ATOMIC
  SELECT coalesce(array_agg(DISTINCT problem ORDER BY problem), '{}')
  FROM pg_catalog.pg_roles AS r,
    LATERAL (
      VALUES
        (CASE WHEN r.rolname <> current_user THEN 'can use role ' || r.rolname END),
        (CASE WHEN r.rolsuper THEN 'superuser' END),
        (CASE WHEN r.rolbypassrls THEN 'can bypass row-level security' END),
        (CASE WHEN r.rolcreaterole THEN 'can create roles' END),
        (CASE WHEN r.rolcreatedb THEN 'can create databases' END),
        (CASE WHEN r.rolreplication THEN 'can replicate' END),
        (CASE WHEN r.rolname = 'continuityos_migrator' THEN 'is the migration role' END),
        (CASE WHEN pg_catalog.has_schema_privilege(r.oid, 'continuityos', 'CREATE')
          THEN 'can create objects in the schema' END),
        (CASE WHEN pg_catalog.has_database_privilege(r.oid, pg_catalog.current_database(), 'CREATE')
          THEN 'can create schemas in the database' END),
        (CASE WHEN EXISTS (
          SELECT FROM pg_catalog.pg_parameter_acl AS p, pg_catalog.aclexplode(p.paracl) AS g
          WHERE g.grantee IN (r.oid, 0)
        ) THEN 'can change protected settings' END),
        (CASE WHEN EXISTS (
          SELECT FROM pg_catalog.pg_namespace AS n
          WHERE n.nspname = 'continuityos' AND n.nspowner = r.oid
        ) OR EXISTS (
          SELECT FROM pg_catalog.pg_class AS c
          WHERE c.relnamespace = 'continuityos'::regnamespace AND c.relowner = r.oid
        ) OR EXISTS (
          SELECT FROM pg_catalog.pg_proc AS f
          WHERE f.pronamespace = 'continuityos'::regnamespace AND f.proowner = r.oid
        ) OR EXISTS (
          SELECT FROM pg_catalog.pg_type AS t
          WHERE t.typnamespace = 'continuityos'::regnamespace AND t.typowner = r.oid
        ) THEN 'owns ContinuityOS objects' END)
    ) AS found (problem)
  WHERE (
      pg_catalog.pg_has_role(current_user, r.oid, 'MEMBER')
      OR pg_catalog.pg_has_role(session_user, r.oid, 'MEMBER')
    )
    AND problem IS NOT NULL;
END;

-- Down Migration

DROP FUNCTION continuityos.role_problems();
DROP POLICY by_agent_token_hash ON continuityos.agent_credentials;
REVOKE SELECT ON continuityos.agent_credentials FROM continuityos_ingest;
REVOKE SELECT
  ON continuityos.projects, continuityos.systems, continuityos.environments,
    continuityos.services, continuityos.service_environments
  FROM continuityos_ingest;
DROP TABLE continuityos.consumer_attempts, continuityos.correlation_summaries,
  continuityos.processed_events, continuityos.event_outbox, continuityos.event_inbox;
ALTER TABLE continuityos.systems DROP CONSTRAINT systems_tenant_id_project_id_id_key;
