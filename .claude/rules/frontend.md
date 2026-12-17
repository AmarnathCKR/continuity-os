---
paths:
  - "apps/console/**/*"
  - "apps/*/src/**/*.tsx"
  - "apps/*/src/**/*.css"
---
# Frontend rules
- Use TypeScript and the repository's established component, routing, styling, and data-fetching patterns.
- Keep server state in the chosen query/cache layer; keep transient UI state local. Do not mirror the same state in multiple stores.
- Treat client-side checks as UX only. The server is authoritative for identity, tenant scope, permissions, and business rules.
- Handle loading, empty, error, stale, and permission-denied states explicitly.
- Support keyboard navigation, semantic HTML, focus visibility, accessible labels, and responsive layouts.
- Do not store access tokens or secrets in localStorage, source maps, query strings, or client bundles.
- Avoid unnecessary client components, large dependencies, duplicate data fetching, and expensive rerenders.
- Add component and interaction tests for meaningful user-facing behavior; use stable accessible selectors.
