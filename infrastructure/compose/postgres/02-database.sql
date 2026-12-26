-- Prepares the application database (ADR-0004). Runs after 01-roles.sh, on first start and from
-- `make db-bootstrap`. Integration tests run it on their own databases. Safe to repeat.

SET client_min_messages = warning;

DO $$
BEGIN
  EXECUTE format('REVOKE ALL ON DATABASE %I FROM PUBLIC', current_database());
  EXECUTE format(
    'GRANT CONNECT ON DATABASE %I TO continuityos_migrator, continuityos_app, '
      'continuityos_ingest, continuityos_relay, continuityos_worker, continuityos_evaluator',
    current_database()
  );
END
$$;

REVOKE ALL ON SCHEMA public FROM PUBLIC;

CREATE SCHEMA IF NOT EXISTS continuityos AUTHORIZATION continuityos_migrator;
GRANT USAGE ON SCHEMA continuityos
  TO continuityos_app, continuityos_ingest, continuityos_relay, continuityos_worker,
    continuityos_evaluator;
