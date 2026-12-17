# ADR-0001: Monorepo and language boundaries

- Status: accepted
- Date: 2026-12-17

## Context

The console, control API, event services, SDK and schemas change together, and the project has a
very small team. The specification fixes TypeScript, Go and Python for different workloads.

## Decision

- Use one repository with pnpm workspaces for TypeScript. Corepack pins the pnpm version.
- TypeScript covers the console, control API and SDK. Go covers ingestion and event processing.
  Python is limited to the optional AI investigator.
- Languages share versioned schemas (JSON Schema, OpenAPI), not internal types.
- Use Biome for linting and formatting, and Node's built-in test runner for repository scripts.
- Add `go.work` and `pyproject.toml` with the first Go and Python code.

## Consequences

One change can update a schema and its consumers atomically. Contributors need several toolchains
eventually, but only Node.js and Docker until Milestone 2.

## Alternatives considered

- One repository per service: coordination overhead with no ownership boundary to justify it.
- ESLint and Prettier: more plugins available, but more packages and configuration. Revisit if the
  console needs a rule Biome lacks.
