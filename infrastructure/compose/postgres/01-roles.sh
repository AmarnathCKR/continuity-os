#!/bin/sh
# Runs once, when the postgres volume is first created.
set -eu

# Superusers bypass row-level security, so the application gets its own
# unprivileged role. Migrations run as POSTGRES_USER and grant it access.
psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" \
  -v app_user="$APP_DB_USER" -v app_pw="$APP_DB_PASSWORD" \
  -v kc_pw="$KEYCLOAK_DB_PASSWORD" <<'SQL'
CREATE ROLE :"app_user" LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS PASSWORD :'app_pw';
CREATE ROLE keycloak LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE PASSWORD :'kc_pw';
CREATE DATABASE keycloak OWNER keycloak;
SQL
