---
paths:
  - "services/control-plane/**/*.ts"
  - "services/*/**/*.ts"
  - "packages/**/*.ts"
  - "apps/*/src/server/**/*.ts"
---
# Node.js / TypeScript backend rules
- Use strict TypeScript. Avoid `any`; prefer `unknown` at untrusted boundaries and narrow it with validators.
- Use the repository's selected package manager and lockfile; do not introduce npm/yarn/pnpm alternatives.
- Validate request bodies, params, headers, and query values with the project's shared validation layer before business logic.
- Keep controllers/handlers thin: parse, authorize, call an application service, map the result to an HTTP response.
- Put business rules in application/domain modules, not route handlers or ORM models.
- Use dependency injection only where it improves testability or lifecycle ownership; avoid service-locator patterns.
- Enforce tenant authorization at the service/data-access boundary, not only in frontend or route middleware.
- Bound request bodies, pagination, concurrency, timeouts, retries, and fan-out. Never retry non-idempotent actions blindly.
- Use structured logs with correlation/trace IDs. Never log tokens, passwords, secrets, full payment details, or unrestricted personal data.
- Use explicit transactions and constraints for invariants. Do not rely on read-then-write checks without concurrency protection.
