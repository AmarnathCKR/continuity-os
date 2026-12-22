# ADR-0011: Fair share leaves room for a newcomer

- Status: Proposed
- Date: 2026-12-22
- Decision owners: Repository owner
- Related issue/PR: Milestone 2, [task 05c](../planning/milestone-2-event-ingestion.md)
- Amends [ADR-0008](0008-agent-credentials-and-ingestion-security.md), section 3: the fair-share rule.

## Context

ADR-0008 divides the gateway's bytes by the number of organizations active in the last minute, once more
than 75% of them are used. Its validation plan says two flooding organizations cannot refuse a third.

The task 05c review showed that the rule does not meet that plan with the default limits. An organization
may send 32 MiB and the gateway 64 MiB, so with two active the share is 32 MiB, which neither can exceed.
Together they empty the bucket, and a third organization that had sent nothing was refused a 1 MiB batch
for about 0.6 seconds.

The rule also refused an organization that was alone, if its own limit was close to the gateway's, although
nobody else needed the room.

## Decision

- **Share:** the gateway's limit divided by the number of active organizations **plus one**. The extra share
  is room for an organization that has sent nothing yet.
- **Alone:** an organization that is the only active one is not held to a share.
- **Unchanged:** the 75% threshold, the one-minute window, and that only what was already sent counts.

With the defaults, two flooding organizations are each refused at about 24 MiB, which leaves about 16 MiB.

## Consequences

- Two or more flooding organizations cannot refuse another one, whether or not it was active before.
- When exactly two organizations are busy, the last quarter of the bucket is held back from them. The bucket
  still refills at its full rate, so this limits bursts more than steady use.
- One organization alone could empty the bucket if its limit were as high as the gateway's. The default is
  half.
- No new setting, and no change to stored data or the API.

## Validation plan

- Two organizations flood with the default ratio of limits, and a third that had sent nothing is accepted.
- An organization alone can use the whole bucket, and everything that refills, for longer than a minute.
