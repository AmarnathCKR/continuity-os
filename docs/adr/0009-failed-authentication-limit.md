# ADR-0009: Failed-authentication limit without lockouts

- Status: Proposed
- Date: 2026-12-22
- Decision owners: Repository owner
- Related issue/PR: Milestone 2, [task 05a](../planning/milestone-2-event-ingestion.md)
- Amends [ADR-0008](0008-agent-credentials-and-ingestion-security.md):
  - section 2: what counts as a failed authentication;
  - section 3: the failed-authentication limit.

## Context

ADR-0008 limits failed authentications to `INGEST_FAILED_AUTH_PER_ADDRESS_PER_MINUTE` (60) per socket
address. Malformed tokens count, and only tokens that matched an active credential in the last minute
are exempt. The limit exists to bound credential lookups in PostgreSQL by tokens nobody holds.

The task 05a reviews found that this rule breaks ADR-0008's own validation plan, which says a producer
with a wrong token cannot lock out a valid one at the same address. The exemption protects only a
producer that succeeded in the last minute. Two ordinary cases lock out the others:

- **Rotation:** an old instance keeps sending its revoked token while a new instance, with a new
  credential, starts at the same address.
- **Misconfiguration:** a producer sends no token, or a malformed one, at more than one request a
  second.

In both, the address's limit stays used up, so a valid producer that is starting, restarting or was
idle for a minute is never looked up and gets 429 until the other producer stops.

A review also found that a token keeps its exemption for up to a minute after its credential is revoked,
so its failures do not count.

## Decision drivers

- A misconfigured producer cannot use up the credential lookups of others at its address.
- Guessing tokens stays bounded at the same rate.
- No new dependency, and bounded memory.

## Considered options

### Keep ADR-0008's rule

No change, and the validation plan is reworded to protect only recently active producers. A restart
during a rotation then needs the old instance to be stopped first.

### Remember recent failures (chosen)

A token that failed in the last minute is answered from memory, without a lookup, so repeating it costs
nothing. Malformed tokens never reach PostgreSQL, so they need no share of the lookup limit.

### A separate lookup allowance when the limit is used up

Well-formed tokens would get, say, one lookup every few seconds after the limit. A flood of wrong tokens
would usually take that slot first, so a valid producer would wait an unpredictable time.

## Decision

The failed-authentication limit counts credential lookups that fail, and nothing else:

| Request | Lookup | Counts against the limit |
|---|---|---|
| No token, or a malformed one | No | No. The per-address request limit (600) still applies |
| A well-formed token that failed in the last minute | No; answered 401 from memory | No |
| A well-formed token that matched an active credential in the last minute | Yes | No (exempt, as in ADR-0008) |
| Any other well-formed token | Yes | Yes. Refunded if it succeeds or the database fails, but not if the client hangs up during the lookup |

- **Remembered failures:** a token whose lookup finds no credential, or a revoked, expired or
  wrong-scope one, is remembered by its hash for one minute.
  - The memory is shared by all addresses, because whether a token fails does not depend on who sends it.
    The failure's reason and credential are remembered with it, so a repeat is logged with them.
  - It holds at most 10,000 hashes. When it is full, a new failure evicts one at random, so a flood of
    new failures cannot reliably push out a particular token. An evicted token counts again at its next
    failure, as with ADR-0008, so eviction never grants more lookups.
  - A remembered token cannot become valid within the minute. Tokens are random, so none is issued for
    an existing hash, and revocation and expiry are final.
- **Exemption ends on failure:** a token that was exempt and now fails loses its exemption at once, is
  remembered as failed, and its failure uses up to one unit, without taking the limit below empty.
- **One local address:** every address in 127.0.0.0/8 is one key for the gateway's limits, so a local
  process cannot multiply them by binding several loopback addresses.
- **Unchanged:** the limit's value, its key (the socket address), the exemption for tokens that matched
  in the last minute, the 429 response with `Retry-After`, and the order of checks in
  [ADR-0007, section 3](0007-ingestion-architecture-and-delivery.md#3-request-handling).

## Consequences

### Positive

- A misconfigured producer that repeats one wrong token, or sends none, uses at most one unit a minute
  while the memory has room.
- A valid producer at the same address is looked up at once, even after a restart, unless the address
  is also over its request limit or is sending fresh random tokens.
- A revoked credential's failures count from the first one.

### Negative / trade-offs

- **Fresh random tokens** still use up the limit. An address that sends many different unknown tokens can
  still delay a producer that has not succeeded in the last minute, as with ADR-0008. That is guessing,
  which the limit exists to slow.
- **The per-address request limit** (600 a minute) still counts every request, including malformed ones.
  A producer that sends more than 10 a second delays everything else at its address, including other
  producers, until it slows down. Health checks are exempt from it.
- **A full memory:** 10,000 different failing tokens a minute, from at least 167 addresses, makes
  evictions frequent, and a repeated token then counts once per eviction instead of once a minute.
- **Memory:** up to 10,000 more hashes per gateway instance, under 2 MB.
- **Per instance:** like the limits, the memory is per gateway instance.

### Security and privacy

- Lookups by unknown tokens stay bounded at `INGEST_FAILED_AUTH_PER_ADDRESS_PER_MINUTE` per address.
- Only token hashes are kept, in memory, never logged.
- Malformed tokens are still refused before any database access, and still count against the
  per-address request limit.

### Data and compatibility

No change to the API, responses or stored data. Requests that ADR-0008 refused with 429 may now get
401, or succeed.

### Operations and recovery

The log's `cause_code` is `repeated_failure` for a failure answered from memory, with the credential and
organization IDs of the first failure when one was found. A client that hangs up during the lookup is
logged as `client_closed`.

### Cost

None.

## Validation plan

- Repeating a revoked or unknown token at one address looks it up once a minute and counts once, apart
  from requests already in flight when the first failure is remembered.
- After 100 requests with a revoked, unknown, malformed or missing token, a valid producer never seen at
  that address succeeds.
- New random tokens are still refused after the limit, and a recently matched token is not.
- A credential revoked while its token is exempt counts its first failure, and is not looked up again
  within the minute, even when the memory is full.
- The memory is shared across addresses, evicts at random when full, and a client that hangs up keeps its
  charge.
