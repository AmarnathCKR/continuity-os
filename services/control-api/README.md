# control-api

Node.js and TypeScript API for tenants, the registry and, later, contracts, policy and approvals.
Design: [ADR-0003](../../docs/adr/0003-control-api-technology-stack.md) and
[control plane architecture](../../docs/architecture/control-plane.md).

_Status: skeleton. Only health checks exist. It has no database, sign-in or tenant data yet._

## Commands

Run from the repository root.

| Command | Purpose |
|---|---|
| `make api` | Run on <http://127.0.0.1:8080> and restart on changes |
| `make openapi` | Regenerate [openapi.json](../../docs/api/openapi.json) after changing a route |
| `make check` | All checks, including a stale `openapi.json` |

## Layout

| File | Purpose |
|---|---|
| `src/main.ts` | Startup and shutdown |
| `src/app.ts` | Server limits, error handling and route registration |
| `src/config.ts` | Every setting the process may receive |
| `src/errors.ts` | Error codes and the response envelope |
| `src/logging.ts` | Log format and the allowlist of fields |
| `src/telemetry.ts`, `src/http-telemetry.ts` | Traces, metrics and one log line per request |
| `src/modules/` | One directory per feature |

## Rules for new code

- **Routes:** declare Zod schemas for all input and every response, with `default: errorEnvelope`.
  Use `z.strictObject` for input so that unknown fields are rejected.
- **Errors:** throw `AppError` with a code from `errors.ts`. Anything else becomes a generic 500.
  Never rename a published code.
- **Logs:** a field not listed in `logging.ts` is dropped. Error messages appear only when
  `APP_ENV=local`, because they can contain user input. Do not put data in the log message itself;
  the allowlist cannot filter it.
- **Settings:** add them to `config.ts` and `.env.example`. `make api` passes on only declared settings,
  which keeps database administrator credentials out of this process.

Set `OTEL_TRACES_EXPORTER=console` or `OTEL_METRICS_EXPORTER=console` in `.env` to print telemetry.

OpenTelemetry packages must share one version. 3.1.2 is used because 3.2.0 was published one day
before this was written, and pnpm's release-age check rejects packages that new.
