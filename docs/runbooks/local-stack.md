# Local stack troubleshooting

| Symptom | Cause and fix |
|---|---|
| `run make setup` error from Compose | `.env` is missing or lacks a value. Run `make setup`, or compare it with `.env.example`. |
| Password authentication failed | `.env` was recreated after the database volume, or predates a role. Run `make setup`, then `make db-bootstrap`, which applies `.env`'s passwords to every role and creates missing ones. Data is kept. |
| `DATABASE_MIGRATOR_URL is not set`, Compose says `run make setup`, or the API names a missing setting such as `AGENT_CREDENTIAL_TTL_DAYS` | `.env` predates a new setting. Run `make setup`, which adds missing settings and keeps current ones. |
| Migration fails because a role or schema is missing | The volume predates a role. Run `make setup` and `make db-bootstrap`, then `make migrate`. |
| The API says its role can bypass tenant isolation | `DATABASE_URL` uses the wrong role. It must use `continuityos_app`. Do not work around this check. |
| The ingestion gateway says settings meant for other processes are in the environment | It was started with more of `.env` than its own settings, or with a `PG*` variable such as `PGPASSWORD`. Start it with `make gateway`, which passes only those in `services/ingestion-gateway/internal/config/settings.json`. |
| The ingestion gateway says its session must not run it | `INGEST_DATABASE_URL` must log in as `continuityos_ingest`, and `continuityos.role_problems()` must find nothing. If a `log_parameter_max_length` setting is named, run `make db-bootstrap`. If `role_problems()` does not exist, run `make migrate`. Do not work around these checks. |
| The ingestion gateway says `INGEST_HOST` is invalid | It must be a loopback address such as `127.0.0.1`. Agent tokens are bearer tokens and the gateway serves plain HTTP. |
| The ingestion gateway names a missing or invalid limit, such as `INGEST_BYTES_PER_MINUTE` | `.env` predates it: run `make setup`. Each per-minute limit must hold at least one full batch (`INGEST_MAX_BATCH_EVENTS` or `INGEST_MAX_BATCH_BYTES`), and an event may not be larger than a batch. |
| An organization is limited to 600 events a minute, not 1,800 | `.env` predates the new default, and `make setup` keeps current values. Set `TENANT_INGEST_RATE_PER_MINUTE=1800`. |
| The gateway answers 429 | `cause_code` in its log names the limit, such as `credential_events` or `gateway_bytes`. `Retry-After` says when to retry. |
| `make simulate` says the gateway refused the token | The credential was revoked, has expired, or was deleted with the data. Empty `SAMPLE_COMMERCE_AGENT_TOKEN` in `.env`, then run `make seed` with `make api` running. |
| Port already in use | Change `POSTGRES_PORT`, `REDIS_PORT` or `KEYCLOAK_PORT` in `.env`, and the matching URLs. |
| Realm file changes have no effect, or the client secret is rejected | Keycloak imports the realm only if it does not exist. Run `make keycloak-bootstrap`, which applies the file to the existing realm. It does not change existing protocol mappers; for those, use `make infra-reset`. |
| A test user cannot sign in | Run `make keycloak-bootstrap`. It resets the password of `alice`, `bob` and `carol` to `DEV_USER_PASSWORD`. |
| The API returns 401 for a fresh token | `cause_code` in its log gives the reason. The issuer must match `OIDC_ISSUER_URL` exactly, so use `localhost`, not `127.0.0.1`. |
| The API returns 503 for every token | It cannot fetch signing keys. Check that Keycloak is running and `OIDC_JWKS_URL` is correct. |
| Keycloak is slow or restarts | Give the container runtime at least 4 GB of memory. |
| Console pages show an error with "relation … does not exist" in the API log | The database predates a migration. Run `make migrate`. |
| `make test-browser` or `make test-e2e` says a port is in use | They start their own servers, and never reuse one that is running. Stop `make console`, `make api` and `make gateway`. A relay or worker may keep running. |
| `make test-e2e` says Kafka did not answer | Run `make events-up`. |
| `make test-e2e` stops because a program names a missing setting | `.env` predates it. Run `make setup`. |
| Playwright says a browser executable is missing | Run `corepack pnpm --filter @continuityos/console exec playwright install` once. |
| Safari cannot sign in to the console | Safari refuses `__Host-` cookies on `http://localhost`. Use Chrome or Firefox locally. |
| An invitation link answers "not sent from ContinuityOS" | The console was opened at another address than `CONSOLE_URL`, such as `127.0.0.1`. Open it at `CONSOLE_URL` and create the invitation again. |
| `make seed` cannot reach the API | Start `make api` first. The seed signs in as `alice` and `bob`, so `make keycloak-bootstrap` must have run. |

## Demo data

`make seed` creates Acme Retail, owned by `alice`, with `bob` as an engineer who joined by invitation,
and the `sample-commerce` system with `sandbox` and `development` environments and three services.
`carol` is not a member. It uses the public API, so it follows the same rules as real use, and running
it again only completes what is missing. To remove the data, run `make infra-reset`, which deletes all
local data.

It also creates an agent credential for `sandbox` and saves its token in `.env` as `SAMPLE_COMMERCE_AGENT_TOKEN`,
unless that already has one. `make simulate` then sends sample checkouts to a running `make gateway`; see
[sample-commerce](../../apps/sample-commerce/README.md).

## Agent credentials

Producers send events with agent credentials
([ADR-0008](../adr/0008-agent-credentials-and-ingestion-security.md)). Owners and admins manage them
on the console's "Agent credentials" page, or through `/organizations/{org}/agent-credentials`.

- **The token** (`cos_agent_` and 43 more characters) is shown once, in the create response. Only its
  SHA-256 hash is stored, and the API cannot read even that. A lost token cannot be recovered: revoke the
  credential and create another.
- **Limits:** an environment has at most 20 active credentials. Each expires after
  `AGENT_CREDENTIAL_TTL_DAYS` (90).
- **A leaked token:** revoke its credential in the console, or with
  `POST /organizations/{org}/agent-credentials/{id}/revoke`.
  The revocation waits for batches already being written, then no event is accepted with it. It cannot
  be undone. A 503 means the outcome is unknown: send it again until it returns 200 with status
  `revoked`.
- **What a leaked token sent:** "Events it sent" on the credential in the console, or
  `GET /organizations/{org}/events?credentialId={id}`. Owners, admins, operators and engineers can read events. They cannot be deleted or quarantined yet.
- **Finding a leak:** `make security` and the pre-commit hook flag `cos_agent_` tokens in the repository
  (`.gitleaks.toml`), and so does CI's hygiene check.

## Event stream

`make events-up` starts Kafka and creates its topics; it is safe to repeat. `make relay` then publishes stored events,
and `make worker` builds correlation summaries from them.
`make events-down` stops Kafka and keeps its data. Kafka uses about 330 MB of memory. It has no authentication, so it
listens on this machine only.

| Symptom | Cause and fix |
|---|---|
| The relay says Kafka is unavailable, with `UNKNOWN_TOPIC_OR_PARTITION` | The topics are missing. Run `make events-up`. |
| The relay says Kafka is unavailable, with `no connection` or `timed out` | Kafka is not running or not answering. Run `make events-up`. Events stay queued and nothing is lost. |
| The relay says Kafka is unavailable, with `the broker is not on this machine` | The broker advertises another address than 127.0.0.1. Use the broker of `make events-up`. |
| The relay says it is standing by | Another relay is active. That is normal, and only one is needed. |
| The relay says its session must not run it, and names `transaction_timeout` | Run `make db-bootstrap`. |
| The worker refuses `KAFKA_CONSUMER_GROUP` | `make setup` keeps old values. In `.env`, set `KAFKA_CONSUMER_GROUP=continuityos-correlation-projector`. |
| The worker says `WORKER_MAX_ATTEMPTS` is missing | Run `make setup`, which adds new settings. |
| The worker says its role lacks a privilege, or that the event tables are not those of this version | Run `make migrate`. No message was dead-lettered for it. |
| The worker says the stream failed | The code is Kafka's, as for the relay above. `ILLEGAL_GENERATION` or `UNKNOWN_MEMBER_ID` means that Kafka gave its partitions to another worker, for example after the Mac slept. It joins again by itself. |
| The worker says the stream failed, with `a batch expands too much to be read` | It has dead-lettered a batch that the relay did not write, and reads on after it. |
| The worker says the database is unavailable | It waits, and no message is blamed. Run `make infra-up`. |
| A restarted worker does nothing for 10 seconds | Kafka is waiting for the crashed one before it gives its partitions away. |
| Correlations are missing or behind | Check that `make relay` and `make worker` run, then the lag and the dead letters below. |

These commands need a PostgreSQL prompt as the relay's role, which sees every organization's queue but no event data:

```sh
docker exec -it continuityos-postgres-1 sh -c 'psql -U "$POSTGRES_USER" -d continuityos'
```

```sql
SET ROLE continuityos_relay;

-- The backlog, and how old it is.
SELECT count(*) AS waiting, min(created_at) AS oldest FROM continuityos.event_outbox WHERE parked_at IS NULL;

-- Parked events. The relay's log has the reason, by record ID.
SELECT record_id, tenant_id, publish_attempts, parked_at FROM continuityos.event_outbox WHERE parked_at IS NOT NULL;

-- Once the cause is fixed, let the relay try one again.
UPDATE continuityos.event_outbox SET publish_attempts = 0, parked_at = NULL WHERE record_id = '…';
```

**Kafka's data is lost** (`make infra-reset`, or a deleted volume): events that were already published are no longer on
the stream, but PostgreSQL still has them. Queue them again as the migration role, for one organization at a time:

```sql
SET ROLE continuityos_migrator;
SET app.tenant_id = '…';
INSERT INTO continuityos.event_outbox (record_id, tenant_id)
SELECT id, tenant_id FROM continuityos.event_inbox ON CONFLICT (record_id) DO NOTHING;
```

Consumers ignore events they have already handled, so queueing too many is safe.

### Consumer lag and dead letters

How far the worker is behind, by partition (`LAG`):

```sh
docker exec -e KAFKA_HEAP_OPTS=-Xmx128m continuityos-kafka-1 /opt/kafka/bin/kafka-consumer-groups.sh \
  --bootstrap-server kafka:19092 --describe --group continuityos-correlation-projector
```

The dead letters, with their reasons. It commits nothing, and ends with a `TimeoutException`
after five seconds without a message:

```sh
docker exec -e KAFKA_HEAP_OPTS=-Xmx128m continuityos-kafka-1 /opt/kafka/bin/kafka-console-consumer.sh \
  --bootstrap-server kafka:19092 --topic continuity.events.dlq.v1 --from-beginning --timeout-ms 5000 \
  --formatter-property print.offset=true --formatter-property print.headers=true
```

The [worker's README](../../services/event-worker/README.md#dead-letters) explains the reason codes. Kafka keeps dead
letters for 7 days. The events themselves stay in PostgreSQL, so none is lost, but a dead-lettered event is missing
from its summary. Once the cause is fixed, send it back to the stream. Give the offsets that the command above shows,
and look at a dry run first:

```sh
make dlq-replay FROM=0 TO=9 DRY_RUN=1
make dlq-replay FROM=0 TO=9
```

| Reason | Replay it? |
|---|---|
| `PROCESSING_FAILED` | Yes, once the database error in `dlq-message` is fixed |
| `CRASH_LOOP` | Yes, once the worker is fixed. Before that, it crashes again |
| `TENANT_REFUSED` | Yes, once the row-level security policies are right |
| `UNKNOWN_RECORD` | Only if the event was missing for a time, as after restoring a database |
| `EVENT_MISMATCH`, `INVALID_MESSAGE` | No: the message itself is wrong, and fails again. If it was a real event, queue it again with the statement above, adding `WHERE id = '…'` after `event_inbox` with the `cosrecordid` of the dead letter |

Replaying a range twice counts nothing twice, and deletes no dead letter. The
[worker's README](../../services/event-worker/README.md#replaying-dead-letters) has the other options.

`UNKNOWN_RECORD` for many messages usually means that the database was reset but Kafka was not. They are harmless.

## Database roles

| Role | Used by | Credentials |
|---|---|---|
| `POSTGRES_USER` (superuser) | `make db-bootstrap` and test setup only | `POSTGRES_PASSWORD` |
| `continuityos_migrator` | `make migrate`, `make migrate-down` | `DATABASE_MIGRATOR_URL` |
| `continuityos_app` | Control API | `DATABASE_URL` |
| `continuityos_ingest` | Ingestion gateway (`make gateway`) | `INGEST_DATABASE_URL` |
| `continuityos_relay` | Outbox relay (task 09). The one role that reads every tenant: event attributes and the queue, never `data` | `RELAY_DATABASE_URL` |
| `continuityos_worker` | Event worker (`make worker`). It reads event attributes, never `data`, of the organization that each message names | `WORKER_DATABASE_URL` |
| `continuityos_evaluator` | Contract evaluator (Milestone 3, task 06b). It reads events, `data` included, one organization at a time, and published contract versions. The second role that reaches every tenant: it may find and claim due deadlines while no organization is set, and change nothing else of them ([ADR-0014](../adr/0014-contract-evaluation.md), section 12) | `EVALUATOR_DATABASE_URL` |

The worker and the evaluator each read and write only their own rows in `processed_events` and
`consumer_attempts`: a restrictive policy compares each row's consumer with the session's role. Published
contract versions and results cannot be changed or deleted by any role, the superuser included, through
anything that fires triggers. Each organization has a random key secret, created with it, that only the
evaluator can read.

`SELECT continuityos.role_problems()` lists anything that would let the session bypass tenant isolation:
a forbidden property of the role it logged in as or uses, or any other role it can become. An empty list
means none. The gateway, the relay and the worker refuse to start unless it is empty, and check every new
connection the same way. The gateway also refuses a session whose
`log_parameter_max_length` or `log_parameter_max_length_on_error` is not 0. The isolation catalog test
runs `role_problems()` for every role. The control API runs the same rules in its own
startup query, so it can refuse a role before migrations exist; a test keeps the two in step.
The catalog test also compares each role's grants with a reviewed list in
`services/control-api/integration/isolation-catalog.ts`.

To undo a migration, run `make migrate-down`. It reverses one migration and deletes the data in any
table that the migration created.

Integration tests create databases named `continuityos_test_*`, and the gateway's tests create roles
named `test_gateway_*`, and remove them afterwards. If a run is killed, leftover ones are safe to drop:
for a role, `DROP OWNED BY` it in each leftover database first, or drop those databases.

`make test-e2e` also creates Kafka topics and a consumer group named `continuityos-e2e-*`. If they are left behind, they
are safe to delete:

```sh
docker exec -e KAFKA_HEAP_OPTS=-Xmx128m continuityos-kafka-1 /opt/kafka/bin/kafka-topics.sh \
  --bootstrap-server kafka:19092 --delete --topic 'continuityos-e2e-.*'
```

## Stopping

`make infra-down` keeps data. `make infra-reset` deletes it.
