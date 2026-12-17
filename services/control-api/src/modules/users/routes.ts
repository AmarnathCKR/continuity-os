import { z } from "zod";
import type { App } from "../../app.ts";
import { currentUser } from "../../auth/authentication.ts";
import { errorEnvelope } from "../../errors.ts";

const meResponse = z.object({
  id: z.uuid(),
  email: z.string().nullable(),
  displayName: z.string().nullable(),
});

export function registerUserRoutes(app: App): void {
  app.get(
    "/me",
    {
      schema: {
        operationId: "getCurrentUser",
        tags: ["users"],
        summary: "The signed-in user",
        response: { 200: meResponse, default: errorEnvelope },
      },
    },
    async (request) => currentUser(request),
  );
}
