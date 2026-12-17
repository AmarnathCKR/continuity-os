---
paths:
  - "**/auth/**/*"
  - "**/*auth*"
  - "**/*permission*"
  - "**/*tenant*"
  - "**/*secret*"
  - "**/*crypto*"
  - "**/*security*"
  - "SECURITY.md"
---
# Security and tenancy rules
- Deny by default. Authorization is checked server-side on every protected operation.
- Derive tenant identity from the authenticated principal and validated membership; never trust a client-supplied tenant ID by itself.
- Use least privilege, short-lived credentials, secure password hashing, safe session/token handling, and rotation-ready secret interfaces.
- Prevent IDOR/BOLA, SSRF, injection, mass assignment, unsafe deserialization, path traversal, and cross-tenant cache/query leakage.
- Avoid leaking whether another tenant's object exists. Use consistent not-found/forbidden semantics according to the API threat model.
- Treat logs, traces, metrics labels, AI prompts, support exports, and audit payloads as potential data-exfiltration channels.
- Threat-model changes to identity, tenancy, cryptography, audit, recovery execution, or sensitive data flows before implementation.
- Never weaken authentication, authorization, CSRF, CORS, rate limits, or security headers to make a test pass.
