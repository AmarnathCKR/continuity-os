# platform

The library that the Go programs share. It is a module of its own because each service is one, and Go lets only code
under `services/` import it. A service finds it through `go.work`, and a `replace` line in its `go.mod`.

| Package | Holds |
|---|---|
| `settings` | Reading settings, and refusing to start with another program's secrets |
| `postgres` | The check of a session's database role, and errors that are safe to log |
| `broker` | A dialer that connects to a Kafka broker on this machine only, and Kafka errors that are safe to log |
| `retry` | Waits between attempts at something that is unavailable |
| `logging` | The JSON logger |
| `testdb` | The database for integration tests (build tag `integration`) |
| `testkafka` | Topics for tests against the real Kafka (build tags `integration` and `events`) |
| `testkit` | Small helpers for tests |

Most of it enforces [ADR-0008](../../../docs/adr/0008-agent-credentials-and-ingestion-security.md). It exists once so that
two copies of a security check cannot drift apart.

Message formats do not belong here. A program that writes a message and one that reads it each define it, because they
can run different versions.

`make go-check` runs its unit tests. The services' integration tests cover `postgres` against a real database.
