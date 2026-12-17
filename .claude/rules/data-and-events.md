---
paths:
  - "**/*schema*"
  - "**/*migration*"
  - "**/*contract*"
  - "**/*event*"
  - "**/*.proto"
  - "**/migrations/**/*"
---
# Data, contracts, and event rules
- Treat persisted schemas, public APIs, event names, fields, ordering, and semantics as versioned interfaces.
- Never silently rename/remove a persisted or externally consumed field. Use expand-migrate-contract or an explicitly documented compatible rollout.
- Include event ID, event type, schema version, tenant ID, aggregate/entity ID, occurrence time, producer, trace/correlation ID, and payload where appropriate.
- Distinguish event occurrence time from ingestion/processing time; define clock and ordering assumptions.
- Design consumers for duplicates, redelivery, out-of-order events, poison messages, replay, and partial failure.
- Enforce tenant-scoped uniqueness and indexes. Never depend on application-only validation for critical uniqueness/integrity constraints.
- Migrations must be reversible where practical, safe on existing data, bounded in lock impact, and tested against representative fixtures.
- Do not store secrets or unnecessary personal data in event payloads, audit records, logs, or analytics tables.
