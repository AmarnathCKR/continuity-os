import { randomUUID } from "node:crypto";
import {
  type IncomingMessage,
  type ServerResponse,
  STATUS_CODES,
} from "node:http";
import type { Socket } from "node:net";
import swagger from "@fastify/swagger";
import Fastify, {
  type FastifyBaseLogger,
  type FastifyInstance,
  type FastifyReply,
  type FastifyRequest,
  type RawServerDefault,
} from "fastify";
import {
  jsonSchemaTransform,
  jsonSchemaTransformObject,
  serializerCompiler,
  validatorCompiler,
  type ZodTypeProvider,
} from "fastify-type-provider-zod";
import { requireAuthentication } from "./auth/authentication.ts";
import type { Principal, VerifyToken } from "./auth/token-verifier.ts";
import type { Config } from "./config.ts";
import type { TenantDatabase } from "./database.ts";
import { AppError, toAppError } from "./errors.ts";
import { HttpTelemetry } from "./http-telemetry.ts";
import { Idempotency } from "./idempotency.ts";
import { createLoggerOptions, SafeLogController } from "./logging.ts";
import { registerContractRoutes } from "./modules/contracts/routes.ts";
import { registerCredentialRoutes } from "./modules/credentials/routes.ts";
import { registerEventRoutes } from "./modules/events/routes.ts";
import { registerHealthRoutes } from "./modules/health/routes.ts";
import { registerMemberRoutes } from "./modules/members/routes.ts";
import { registerOrganizationRoutes } from "./modules/organizations/routes.ts";
import { registerRegistryRoutes } from "./modules/registry/routes.ts";
import { registerUserRoutes } from "./modules/users/routes.ts";
import type { CurrentUser } from "./modules/users/users.ts";
import { CursorSigner } from "./pagination.ts";
import type { Telemetry } from "./telemetry.ts";

export type App = FastifyInstance<
  RawServerDefault,
  IncomingMessage,
  ServerResponse,
  FastifyBaseLogger,
  ZodTypeProvider
>;

const MAX_BODY_BYTES = 64 * 1024;
const REQUEST_ID_HEADER = "x-request-id";
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export interface Dependencies {
  /** Rejects when a dependency is unavailable. */
  checkReadiness: () => Promise<void>;
  verifyToken: VerifyToken;
  resolveUser: (principal: Principal) => Promise<CurrentUser>;
  database: TenantDatabase;
}

/** Returns an app that is not yet listening, so that callers can add routes first. */
export async function buildApp(options: {
  config: Config;
  telemetry: Telemetry;
  dependencies: Dependencies;
  logStream?: { write(line: string): void };
}): Promise<App> {
  const { config, dependencies } = options;
  const http = new HttpTelemetry(options.telemetry);
  let closing = false;

  const sendError = (
    error: unknown,
    request: FastifyRequest,
    reply: FastifyReply,
  ) => {
    const appError = toAppError(error);
    http.recordError(request, appError);
    if (appError.status === 401) reply.header("www-authenticate", "Bearer");
    return reply
      .code(appError.status)
      .header(REQUEST_ID_HEADER, request.id)
      .send(appError.toEnvelope(request.id));
  };

  const app: App = Fastify({
    logger: createLoggerOptions(config, options.logStream),
    logController: new SafeLogController(),
    bodyLimit: MAX_BODY_BYTES,
    requestTimeout: config.REQUEST_TIMEOUT_MS,
    handlerTimeout: config.REQUEST_TIMEOUT_MS,
    // Fastify's own shutdown response does not use the standard envelope. See onRequest below.
    return503OnClosing: false,
    requestIdHeader: false,
    genReqId(request) {
      const supplied = request.headers[REQUEST_ID_HEADER];
      return typeof supplied === "string" && UUID.test(supplied)
        ? supplied.toLowerCase()
        : randomUUID();
    },
    // Runs for unreadable URLs, which never reach the request hooks.
    frameworkErrors(error, request, reply) {
      const rawRequest = request as unknown as FastifyRequest;
      http.start(rawRequest);
      reply.raw.once("finish", () =>
        http.finish(rawRequest, reply.raw.statusCode),
      );
      sendError(error, rawRequest, reply as unknown as FastifyReply);
    },
    clientErrorHandler(error, socket) {
      sendConnectionError(error, socket, app.log);
    },
  }).withTypeProvider<ZodTypeProvider>();

  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);

  http.register(app as unknown as FastifyInstance);
  app.addHook("onRequest", async (request, reply) => {
    reply.header(REQUEST_ID_HEADER, request.id);
    if (closing) throw new AppError("SERVICE_UNAVAILABLE");
  });
  app.addHook("preClose", async () => {
    closing = true;
  });

  app.setErrorHandler((error, request, reply) =>
    sendError(error, request, reply),
  );
  app.setNotFoundHandler((request, reply) =>
    sendError(new AppError("NOT_FOUND"), request, reply),
  );

  await app.register(swagger, {
    openapi: {
      openapi: "3.1.0",
      info: { title: "ContinuityOS Control API", version: "1" },
      components: {
        securitySchemes: {
          accessToken: { type: "http", scheme: "bearer", bearerFormat: "JWT" },
        },
      },
      // Applies to every operation that does not opt out, as the health checks do.
      security: [{ accessToken: [] }],
    },
    transform: jsonSchemaTransform,
    transformObject: jsonSchemaTransformObject,
  });
  await app.register(
    async (api) => {
      registerHealthRoutes(api as App, dependencies.checkReadiness);
      // Everything except health checks belongs in here.
      await api.register(async (scope) => {
        requireAuthentication(scope as App, dependencies);
        registerUserRoutes(scope as App);
        const shared = {
          database: dependencies.database,
          cursors: new CursorSigner(config.CURSOR_SIGNING_KEY),
          idempotency: new Idempotency(config.IDEMPOTENCY_KEY_RETENTION_HOURS),
        };
        registerOrganizationRoutes(scope as App, shared);
        registerMemberRoutes(scope as App, { ...shared, config });
        registerRegistryRoutes(scope as App, { ...shared, config });
        registerCredentialRoutes(scope as App, { ...shared, config });
        registerEventRoutes(scope as App, shared);
        registerContractRoutes(scope as App, { ...shared, config });
      });
    },
    { prefix: config.CONTROL_API_BASE_PATH },
  );
  return app;
}

/** Answers requests that Node.js could not parse, so no request object exists. */
function sendConnectionError(
  error: Error & { code?: string },
  socket: Socket,
  log: FastifyBaseLogger,
): void {
  if (error.code === "ECONNRESET" || socket.destroyed) return;
  const recognized = toAppError(error);
  const appError =
    recognized.code === "INTERNAL_ERROR"
      ? new AppError("MALFORMED_REQUEST")
      : recognized;
  const requestId = randomUUID();
  log.info(
    { error_code: appError.code, error_class: appError.errorClass },
    "unreadable request",
  );
  if (socket.writable) {
    const body = JSON.stringify(appError.toEnvelope(requestId));
    socket.write(
      [
        `HTTP/1.1 ${appError.status} ${STATUS_CODES[appError.status]}`,
        "Content-Type: application/json; charset=utf-8",
        `Content-Length: ${Buffer.byteLength(body)}`,
        `${REQUEST_ID_HEADER}: ${requestId}`,
        "Connection: close",
        "",
        body,
      ].join("\r\n"),
    );
  }
  socket.destroySoon();
}
