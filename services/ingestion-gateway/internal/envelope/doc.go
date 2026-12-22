// Package envelope validates ingestion requests against ADR-0006. It mirrors the TypeScript validator in
// packages/event-schema, and the shared fixtures there hold both to the same status, code and path for
// every case. Its JSON tokenizer is our own, not encoding/json/v2 (ADR-0010).
package envelope
