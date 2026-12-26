#!/bin/sh
# Creates the database roles (ADR-0004, ADR-0008). PostgreSQL runs this when the volume is first
# created, and `make db-bootstrap` runs it again. It must stay safe to repeat and must never delete data.
set -eu

psql -v ON_ERROR_STOP=1 --quiet --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" \
  -v migrator_pw="$MIGRATOR_DB_PASSWORD" -v app_pw="$APP_DB_PASSWORD" \
  -v kc_pw="$KEYCLOAK_DB_PASSWORD" -v ingest_pw="$INGEST_DB_PASSWORD" \
  -v relay_pw="$RELAY_DB_PASSWORD" -v worker_pw="$WORKER_DB_PASSWORD" \
  -v evaluator_pw="$EVALUATOR_DB_PASSWORD" <<'SQL'
SELECT format('CREATE ROLE %I', name)
FROM unnest(ARRAY[
  'continuityos_migrator', 'continuityos_app', 'keycloak',
  'continuityos_ingest', 'continuityos_relay', 'continuityos_worker', 'continuityos_evaluator'
]) AS name
WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = name)
\gexec

ALTER ROLE continuityos_migrator LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION
  PASSWORD :'migrator_pw';
ALTER ROLE continuityos_app LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION
  PASSWORD :'app_pw';
ALTER ROLE keycloak LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION
  PASSWORD :'kc_pw';

-- One role per ingestion process (ADR-0008, section 5).
ALTER ROLE continuityos_ingest LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION
  PASSWORD :'ingest_pw';
ALTER ROLE continuityos_relay LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION
  PASSWORD :'relay_pw';
ALTER ROLE continuityos_worker LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION
  PASSWORD :'worker_pw';
-- The contract evaluator (ADR-0014, section 12).
ALTER ROLE continuityos_evaluator LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION
  PASSWORD :'evaluator_pw';
-- The gateway binds token hashes as parameters. Statement logs must not record them (ADR-0008,
-- section 2). Only a superuser can change the first; any session can change the second, so the
-- gateway must leave both alone and check them at startup.
ALTER ROLE continuityos_ingest SET log_parameter_max_length = 0;
ALTER ROLE continuityos_ingest SET log_parameter_max_length_on_error = 0;
-- Longer than the relay's produce wait, so a claim is never held longer, even if Kafka hangs
-- (ADR-0007, section 5). A session can change it, so the relay must not.
ALTER ROLE continuityos_relay SET transaction_timeout = '15s';

SELECT 'CREATE DATABASE keycloak OWNER keycloak'
WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = 'keycloak')
\gexec

REVOKE ALL ON DATABASE keycloak FROM PUBLIC;
SQL
