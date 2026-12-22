// Validates every request body in a corpus file and prints one JSON result per line, in the same form
// as the Go gateway's differential test (services/ingestion-gateway/internal/envelope), which compares
// them (ADR-0010).
//
// Usage: node scripts/validate-corpus.ts <corpus.jsonl>
// Each input line is {"body": "<base64>", "variant": n}. The variant chooses the context: the context of
// fixtures/events.json, or that context with one change, as listed in `variants`. The Go test lists the
// same four.
import { readFileSync } from "node:fs";
import {
  type CredentialScope,
  type Limits,
  validateRequest,
} from "../src/index.ts";

interface Context {
  scope: CredentialScope;
  receivedAt: string;
  limits: Limits;
}

const path = process.argv[2];
if (path === undefined) {
  console.error("Usage: node scripts/validate-corpus.ts <corpus.jsonl>");
  process.exit(2);
}
const { context } = JSON.parse(
  readFileSync(new URL("../fixtures/events.json", import.meta.url), "utf8"),
) as { context: Context };

const variants: Context[] = [
  context,
  {
    ...context,
    scope: {
      ...context.scope,
      serviceId: "0194f1a2-0000-7000-8000-0000000000b5",
    },
  },
  {
    ...context,
    limits: {
      maxEventBytes: 200,
      maxBatchEvents: 3,
      maxBatchBytes: 4096,
      allowedClockSkewSeconds: 60,
    },
  },
  { ...context, receivedAt: "2026-12-21T12:00:00.123Z" },
];

const lines: string[] = [];
for (const line of readFileSync(path, "utf8").split("\n")) {
  if (line === "") continue;
  const { body, variant } = JSON.parse(line) as {
    body: string;
    variant: number;
  };
  const chosen = variants[variant];
  if (chosen === undefined) throw new Error(`Unknown variant ${variant}`);
  const result = validateRequest(new Uint8Array(Buffer.from(body, "base64")), {
    scope: chosen.scope,
    receivedAt: new Date(chosen.receivedAt),
    limits: chosen.limits,
  });
  if (!result.ok) {
    lines.push(
      JSON.stringify({
        status: result.status,
        code: result.code,
        message: result.message,
      }),
    );
    continue;
  }
  lines.push(
    JSON.stringify({
      events: result.events.map((event) => {
        if (event.status === "valid") {
          return {
            status: event.status,
            time: event.event.time,
            clockSkew: event.event.clockSkew,
            sequence: event.event.sequence,
            serviceId: event.event.serviceId,
            contentHash: event.event.contentHash,
          };
        }
        if (event.status === "duplicate") {
          return {
            status: event.status,
            eventId: event.eventId,
            duplicateOf: event.duplicateOf,
          };
        }
        return {
          status: event.status,
          code: event.code,
          path: event.path,
          eventId: event.eventId ?? null,
        };
      }),
    }),
  );
}
process.stdout.write(`${lines.join("\n")}\n`);
