---
paths:
  - "docs/**/*"
  - "*.md"
  - ".github/**/*"
---
# Documentation and repository metadata rules
- Documentation must describe behavior that exists or clearly label proposed/future behavior.
- Use Mermaid for architecture and sequence diagrams when it improves clarity; keep diagrams consistent with actual service boundaries.
- Record durable technical trade-offs in ADRs, not only in chat or pull-request comments.
- API/event examples must match the checked-in schema and must not include real secrets or personal data.
- Keep setup instructions reproducible from a clean clone. Mark OS-specific commands explicitly.
- Avoid copying large sections of `PROJECT_SPEC.md` into other docs; link to the canonical section.
