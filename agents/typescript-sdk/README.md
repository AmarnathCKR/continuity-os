# typescript-sdk

Sends events from a Node.js 24 application to the ingestion gateway. It has no runtime dependencies.

```ts
import { ContinuityClient } from "@continuityos/sdk";

const client = new ContinuityClient({
  url: "http://127.0.0.1:8090",
  token: process.env.CONTINUITY_AGENT_TOKEN ?? "",
  source: "/checkout",
  onUndelivered: (outcome) => logger.warn(outcome, "event not delivered"),
});

// No need to wait: send never throws or rejects.
void client.send({
  type: "order.created",
  correlationId: order.checkoutId,
  data: { orderId: order.id, total: order.total },
});

// Before the process exits.
await client.close();
```

An owner or admin creates the token as an agent credential
([runbook](../../docs/runbooks/local-stack.md#agent-credentials)). The gateway decides what a valid event is
([ADR-0006](../../docs/adr/0006-event-envelope.md#2-attributes)).

## What not to send

- **`id`, `source`, `correlationId` and `causationId`** must be opaque. They travel on the event stream, so no
  email addresses, names or customer numbers.
- **`data`** holds opaque references and facts about the operation. No card numbers, secrets, tokens or
  unnecessary personal data: the platform cannot detect them.

## Outcomes

`send` resolves once the event's fate is known. `delivered` says whether it is stored.

| Status | Meaning |
|---|---|
| `accepted` | Stored |
| `duplicate` | Stored already. Also success: usually the first response was lost |
| `rejected` | The gateway refused this event, with a `code` and a `path` to the attribute at fault. Sending it again unchanged does not help |
| `failed` | Not delivered, with a `reason`: `buffer_full`, `closed`, `not_serializable`, `event_too_large`, `network` or `http` |

An event that failed with `network`, `http` or `closed` may still have been stored: an earlier attempt can have
succeeded with its response lost. Send it again only with the same `id`, `time` and content, which is always safe.

## Delivery

- **Batches:** an event waits up to `flushIntervalMs` (100) for others. A request holds at most 100 events and
  1 MiB, and there is one request at a time.
- **Retries:** network errors, timeouts, 408, 429 and 5xx are retried up to `maxRetryAttempts` times, with the
  same bytes. The default is `INGEST_MAX_RETRY_ATTEMPTS`, or 5. Other statuses are not retried.
- **Waits** are random and grow from `retryBaseMs` (500) to at most `retryMaxMs` (30,000). A `Retry-After` from
  the gateway is added in front. One of more than five minutes ends the retries.
- **Proxies:** requests over HTTP to this machine never use one. HTTPS follows the process's Node.js settings.
- **Order** is not guaranteed. The gateway sorts by the events' `time`.
- **Buffer:** at most `maxBufferedEvents` (1,000) and `maxBufferedBytes` (8 MiB) are held, in memory only. More
  are refused with `buffer_full`. Events are lost if the process is killed.
- **`flush()`** waits for every event sent so far. **`close()`** also refuses new ones, and gives up after
  `timeoutMs` (10,000). `Infinity` waits for all of them.

If the gateway's `INGEST_MAX_BATCH_EVENTS`, `INGEST_MAX_BATCH_BYTES` or `INGEST_MAX_EVENT_BYTES` are lowered below
their defaults, it can refuse the SDK's larger requests.

## The token

It is sent only over HTTPS, or over HTTP to this machine, and redirects are not followed. It appears in no error,
outcome or output, and the client logs nothing.

## Tests

`corepack pnpm --filter @continuityos/sdk test` uses a gateway in memory with the real event validator.
`make test-integration` also sends events to the real gateway and PostgreSQL
(`integration/send-events.ts`).
