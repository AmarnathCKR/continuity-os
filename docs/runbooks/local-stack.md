# Local stack troubleshooting

| Symptom | Cause and fix |
|---|---|
| `run make setup` error from Compose | `.env` is missing or lacks a value. Run `make setup`, or compare it with `.env.example`. |
| Password authentication failed | `.env` was recreated after the database volume. Run `make db-bootstrap` to apply its passwords to the migration, application and Keycloak roles. |
| `DATABASE_MIGRATOR_URL is not set`, or Compose says `run make setup` | `.env` predates a new setting. Run `make setup`, which adds missing settings and keeps current ones. |
| Migration fails because a role or schema is missing | The volume predates the migration role. Run `make db-bootstrap`, then `make migrate`. |
| The API says its role can bypass tenant isolation | `DATABASE_URL` uses the wrong role. It must use `continuityos_app`. Do not work around this check. |
| Port already in use | Change `POSTGRES_PORT`, `REDIS_PORT` or `KEYCLOAK_PORT` in `.env`, and the matching URLs. |
| Realm file changes have no effect, or the client secret is rejected | Keycloak imports the realm only if it does not exist. Run `make keycloak-bootstrap`, which applies the file to the existing realm. It does not change existing protocol mappers; for those, use `make infra-reset`. |
| A test user cannot sign in | Run `make keycloak-bootstrap`. It resets the password of `alice`, `bob` and `carol` to `DEV_USER_PASSWORD`. |
| The API returns 401 for a fresh token | `cause_code` in its log gives the reason. The issuer must match `OIDC_ISSUER_URL` exactly, so use `localhost`, not `127.0.0.1`. |
| The API returns 503 for every token | It cannot fetch signing keys. Check that Keycloak is running and `OIDC_JWKS_URL` is correct. |
| Keycloak is slow or restarts | Give the container runtime at least 4 GB of memory. |

## Database roles

| Role | Used by | Credentials |
|---|---|---|
| `POSTGRES_USER` (superuser) | `make db-bootstrap` and test setup only | `POSTGRES_PASSWORD` |
| `continuityos_migrator` | `make migrate`, `make migrate-down` | `DATABASE_MIGRATOR_URL` |
| `continuityos_app` | Services | `DATABASE_URL` |

To undo a migration, run `make migrate-down`. It reverses one migration and deletes the data in any
table that the migration created.

Integration tests create databases named `continuityos_test_*` and remove them afterwards. If a run is
killed, a leftover one is safe to drop.

## Stopping

`make infra-down` keeps data. `make infra-reset` deletes it.
