import { z } from "zod";
import type { App } from "../../app.ts";
import { errorEnvelope } from "../../errors.ts";

const healthResponse = z.object({ status: z.literal("ok") });

export function registerHealthRoutes(
  app: App,
  checkReadiness: () => Promise<void>,
): void {
  const response = { 200: healthResponse, default: errorEnvelope };

  app.get(
    "/health/live",
    {
      schema: {
        operationId: "getLiveness",
        tags: ["health"],
        security: [],
        summary: "The process is running",
        response,
      },
    },
    async () => ({ status: "ok" as const }),
  );

  app.get(
    "/health/ready",
    {
      schema: {
        operationId: "getReadiness",
        tags: ["health"],
        security: [],
        summary: "The service can accept requests",
        response,
      },
    },
    async () => {
      await checkReadiness();
      return { status: "ok" as const };
    },
  );
}
