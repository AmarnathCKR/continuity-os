# sample-commerce

A small shop that produces events for demos and tests. A fixture, not the product: nothing in the core
platform may depend on it.

```sh
make gateway                  # in its own terminal
make seed                     # once, with make api running: creates the agent credential
make simulate                 # 20 checkouts
make simulate CHECKOUTS=200
```

`make simulate` sends successful checkouts with the [SDK](../../agents/typescript-sdk). Each is three events with
one correlation ID, each caused by the one before:

| Event | Source |
|---|---|
| `com.continuityos.order.created` | `/sample-commerce/order-api` |
| `com.continuityos.payment.captured` | `/sample-commerce/payment-api` |
| `com.continuityos.order.completed` | `/sample-commerce/order-api` |

Their `data` follows the [published schemas](../../packages/event-schema/schemas/sample-commerce). All of it is
random: no customers, cards or real orders.

## Lost answers

The events go through a proxy on this machine that forwards each request, waits for the gateway's whole answer, and
then loses one in three of the successful ones. The shop sees a closed connection and cannot know whether its events
were stored, so the SDK sends the same request again. The gateway finds the events already stored and answers
`duplicate`, which is success.

The command prints what happened, and fails if an event was not delivered, if two events share a record, or if no
answer was lost. The producer cannot read events back, so the proof that each is stored exactly once is the
gateway's integration test `TestLostAnswersStoreEveryEventOnce`, which runs this command and counts the rows. The
[end-to-end journey](../../testing/e2e/README.md) runs it too, and counts the events in the console.

## Settings

| Setting | Meaning |
|---|---|
| `SAMPLE_COMMERCE_INGEST_URL` | The gateway's address. It must be an `http://` address of this machine, because the proxy forwards the token without encryption |
| `SAMPLE_COMMERCE_AGENT_TOKEN` | An agent token. `make seed` fills it in if it is empty |
| `INGEST_MAX_RETRY_ATTEMPTS` | How often the SDK sends a request again |

By default the gateway accepts 600 events a minute from one credential, and events sent again count too. A run of
more than about 150 checkouts therefore slows down while the SDK waits as the gateway asks: 200 take about half a
minute, and 1,000, the most allowed, about seven minutes.
