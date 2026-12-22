# ADR-0012: Cap concurrent requests per organization

- Status: Accepted
- Date: 2026-12-22
- Decision owners: Repository owner
- Related issue/PR: Milestone 2, [task 05c](../planning/milestone-2-event-ingestion.md)
- Amends [ADR-0008](0008-agent-credentials-and-ingestion-security.md), section 3: adds a limit.

## Context

The gateway handles at most `INGEST_MAX_CONCURRENT_REQUESTS` (64) requests at once and answers 503 beyond
that. A request keeps its slot while its body arrives, for up to `INGEST_REQUEST_TIMEOUT_MS` (5 seconds).
The task 05c review found that one valid credential could hold all 64 by sending headers and withholding
the bodies. That costs almost none of its byte or event limits, and every other organization gets 503.

## Decision

- One organization may have a **quarter** of the slots in use at once: 16 of 64, and at least 1.
- More are refused with 429 `RATE_LIMITED` and `Retry-After: 1`, before the body is read.
- The key is the verified organization, so unknown tokens cannot use up anyone's share.
- It follows `INGEST_MAX_CONCURRENT_REQUESTS`. There is no new setting.

## Consequences

- One organization cannot stop ingestion for the others. Four acting together still can.
- A producer that sends more than 16 requests at once must retry some. The SDK (task 07) must respect
  `Retry-After`.
- Two credentials of one organization share its 16.
- Like the other limits, it applies per gateway instance.

## Validation plan

- An organization that stalls more requests than there are slots holds only a quarter, the rest get 429,
  and another organization's batch is accepted.
- Its slots are free again once the stalled requests end.
