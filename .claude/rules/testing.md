---
paths:
  - "**/*.test.*"
  - "**/*.spec.*"
  - "**/*_test.go"
  - "testing/**/*"
  - "tests/**/*"
---
# Testing rules
- Test observable behavior and invariants, not implementation trivia.
- Prefer fast unit tests for pure logic; integration tests for database/queue boundaries; end-to-end tests for a small number of critical journeys.
- Use deterministic fixtures, controlled clocks, seeded randomness, and isolated resources. Tests must not call paid APIs or cloud services.
- Cover authorization and cross-tenant isolation, idempotency, retries, duplicate/out-of-order events, cancellation, timeouts, and partial failure where relevant.
- Do not weaken assertions, delete failing tests, or add broad snapshots just to make CI green.
- Add regression tests for fixed bugs. Report skipped tests and environmental blockers explicitly.
