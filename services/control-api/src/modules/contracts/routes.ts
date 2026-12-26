import type { FastifyRequest } from "fastify";
import { z } from "zod";
import type { App } from "../../app.ts";
import type { Actor } from "../../audit.ts";
import { currentUser } from "../../auth/authentication.ts";
import type { Config } from "../../config.ts";
import type { TenantDatabase } from "../../database.ts";
import { errorEnvelope } from "../../errors.ts";
import { type Idempotency, idempotencyHeaders } from "../../idempotency.ts";
import { type CursorSigner, pageQuery } from "../../pagination.ts";
import {
  createContract,
  getContract,
  getVersion,
  listContracts,
  listVersions,
  MAX_CONTRACTS_PER_ORGANIZATION,
  MAX_RULES_PER_EVENT_TYPE,
  MAX_VERSIONS_PER_CONTRACT,
  publishVersion,
  saveDraft,
  validateDocument,
} from "./contracts.ts";

/** A contract document is at most 64 KiB of UTF-8 (ADR-0013, section 1), and JSON escaping can grow it. */
const DOCUMENT_BODY_LIMIT = 512 * 1024;

const source = z
  .string()
  .min(1)
  .max(65_536)
  .describe(
    "The contract in YAML or JSON, at most 64 KiB of UTF-8. Stored as written and shown as text.",
  );

// One line of visible text: no control, format or separator characters.
const note = (max: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    .regex(/^[^\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]*$/u);

const problem = z
  .object({
    code: z.string(),
    path: z
      .string()
      .describe(
        "A JSON Pointer into the document; keys that cannot be shown are `*`",
      ),
    line: z.int().min(1),
    column: z.int().min(1),
  })
  .meta({ id: "ContractProblem" });

const versionSummary = z.object({
  version: z.int().min(1),
  revision: z.int().min(1),
  valid: z.boolean(),
});

const contract = z
  .object({
    id: z.uuid(),
    name: z.string(),
    projectId: z.uuid(),
    systemId: z.uuid(),
    environmentId: z.uuid(),
    process: z.string(),
    target: z
      .object({
        project: z.string(),
        system: z.string(),
        environment: z.string(),
        process: z.string(),
      })
      .describe("The target's current slugs and environment name"),
    createdBy: z.uuid(),
    createdAt: z.iso.datetime(),
    published: z
      .object({
        version: z.int().min(1),
        checksum: z.string(),
        effectiveAt: z.iso.datetime(),
      })
      .nullable()
      .describe("The latest published version, in force from `effectiveAt`"),
    draft: versionSummary.nullable(),
  })
  .meta({ id: "Contract" });

const contractVersion = z
  .object({
    id: z.uuid(),
    contractId: z.uuid(),
    version: z.int().min(1),
    state: z.enum(["draft", "published"]),
    revision: z.int().min(1),
    valid: z.boolean(),
    checksum: z
      .string()
      .nullable()
      .describe(
        "SHA-256 of the normalized document; null when it does not validate",
      ),
    changeSummary: z.string().nullable(),
    createdBy: z.uuid(),
    createdAt: z.iso.datetime(),
    updatedBy: z.uuid(),
    updatedAt: z.iso.datetime(),
    publishedBy: z.uuid().nullable(),
    publishedAt: z.iso.datetime().nullable(),
    effectiveAt: z.iso.datetime().nullable(),
    reviewerNote: z.string().nullable(),
  })
  .meta({ id: "ContractVersion" });

const contractVersionDetail = contractVersion
  .extend({
    source: z.string(),
    document: z
      .record(z.string(), z.unknown())
      .nullable()
      .describe("The normalized document, or null when it does not validate"),
    problems: z.array(problem),
  })
  .meta({ id: "ContractVersionDetail" });

const organizationParams = z.object({ organizationId: z.uuid() });
const contractParams = organizationParams.extend({ contractId: z.uuid() });
const versionParams = contractParams.extend({
  version: z.coerce.number().int().min(1).max(2_147_483_647),
});

const actorOf = (request: FastifyRequest): Actor => ({
  userId: currentUser(request).id,
  requestId: request.id,
});

/** Contracts and their versions (ADR-0013 and ADR-0015). */
export function registerContractRoutes(
  app: App,
  {
    database,
    cursors,
    idempotency,
    config,
  }: {
    database: TenantDatabase;
    cursors: CursorSigner;
    idempotency: Idempotency;
    config: Config;
  },
): void {
  const base = "/organizations/:organizationId/contracts";

  app.get(
    base,
    {
      schema: {
        operationId: "listContracts",
        tags: ["contracts"],
        summary: "Contracts of an organization, newest first",
        params: organizationParams,
        querystring: pageQuery.extend({
          projectId: z.uuid().optional(),
          systemId: z.uuid().optional(),
        }),
        response: {
          200: z.object({
            items: z.array(contract),
            nextCursor: z.string().nullable(),
          }),
          default: errorEnvelope,
        },
      },
    },
    (request) =>
      listContracts(
        database,
        cursors,
        currentUser(request).id,
        request.params.organizationId,
        request.query,
      ),
  );

  app.post(
    base,
    {
      bodyLimit: DOCUMENT_BODY_LIMIT,
      schema: {
        operationId: "createContract",
        tags: ["contracts"],
        summary: "Create a contract and its first draft",
        description: `The document must validate as version 1. Its target's project and system are registered slugs, and its environment a registered name in that system, of kind sandbox, development or test; they are fixed for the contract's life. A project has one contract of each name. An organization has at most ${MAX_CONTRACTS_PER_ORGANIZATION} contracts. Problems are returned as \`CONTRACT_VALIDATION_FAILED\` with each problem's code, path, line and column.`,
        params: organizationParams,
        headers: idempotencyHeaders,
        body: z.strictObject({
          source,
          changeSummary: note(500).optional(),
        }),
        response: { 201: contract, default: errorEnvelope },
      },
    },
    async (request, reply) => {
      const result = await createContract(
        database,
        idempotency,
        actorOf(request),
        request.params.organizationId,
        request.body,
        request.headers["idempotency-key"],
      );
      if (result.replayed) reply.header("idempotent-replayed", "true");
      return reply.code(result.status).send(result.contract);
    },
  );

  app.post(
    `${base}/validate`,
    {
      bodyLimit: DOCUMENT_BODY_LIMIT,
      schema: {
        operationId: "validateContract",
        tags: ["contracts"],
        summary: "Check a contract document without saving it",
        description:
          "With `contractId`, as a version of that contract: by default its draft, or else the next version. Without it, as a new contract. Saves nothing and always answers 200 with the problems found.",
        params: organizationParams,
        body: z.strictObject({
          source,
          contractId: z.uuid().optional(),
          version: z.int().min(1).max(2_147_483_647).optional(),
        }),
        response: {
          200: z.object({
            valid: z.boolean(),
            problems: z.array(problem),
            checksum: z.string().nullable(),
            document: z.record(z.string(), z.unknown()).nullable(),
          }),
          default: errorEnvelope,
        },
      },
    },
    (request) =>
      validateDocument(
        database,
        currentUser(request).id,
        request.params.organizationId,
        request.body,
      ),
  );

  app.get(
    `${base}/:contractId`,
    {
      schema: {
        operationId: "getContract",
        tags: ["contracts"],
        summary: "A contract, with its published version and draft",
        params: contractParams,
        response: { 200: contract, default: errorEnvelope },
      },
    },
    (request) =>
      getContract(
        database,
        currentUser(request).id,
        request.params.organizationId,
        request.params.contractId,
      ),
  );

  app.get(
    `${base}/:contractId/versions`,
    {
      schema: {
        operationId: "listContractVersions",
        tags: ["contracts"],
        summary: "A contract's versions, newest first",
        params: contractParams,
        querystring: pageQuery,
        response: {
          200: z.object({
            items: z.array(contractVersion),
            nextCursor: z.string().nullable(),
          }),
          default: errorEnvelope,
        },
      },
    },
    (request) =>
      listVersions(
        database,
        cursors,
        currentUser(request).id,
        request.params.organizationId,
        request.params.contractId,
        request.query,
      ),
  );

  app.get(
    `${base}/:contractId/versions/:version`,
    {
      schema: {
        operationId: "getContractVersion",
        tags: ["contracts"],
        summary: "One version, with its text, normalized document and problems",
        params: versionParams,
        response: { 200: contractVersionDetail, default: errorEnvelope },
      },
    },
    (request) =>
      getVersion(
        database,
        currentUser(request).id,
        request.params.organizationId,
        request.params.contractId,
        request.params.version,
      ),
  );

  app.put(
    `${base}/:contractId/versions/:version`,
    {
      bodyLimit: DOCUMENT_BODY_LIMIT,
      schema: {
        operationId: "saveContractDraft",
        tags: ["contracts"],
        summary: "Save the draft, or start the next version's draft",
        description: `Saving the existing draft needs the \`revision\` you read; another save in between gives \`REVISION_CONFLICT\`. Starting a draft takes the next version number, without \`revision\`. A document with problems is saved and returned with them, but cannot be published. A contract has at most ${MAX_VERSIONS_PER_CONTRACT} versions.`,
        params: versionParams,
        body: z.strictObject({
          source,
          changeSummary: note(500).optional(),
          revision: z.int().min(1).optional(),
        }),
        response: {
          200: contractVersionDetail,
          201: contractVersionDetail,
          default: errorEnvelope,
        },
      },
    },
    async (request, reply) => {
      const result = await saveDraft(
        database,
        actorOf(request),
        request.params.organizationId,
        request.params.contractId,
        request.params.version,
        request.body,
      );
      return reply.code(result.created ? 201 : 200).send(result.version);
    },
  );

  app.post(
    `${base}/:contractId/publish`,
    {
      schema: {
        operationId: "publishContractVersion",
        tags: ["contracts"],
        summary: "Publish the draft you reviewed",
        description: `\`revision\` and \`checksum\` are those you reviewed: a draft changed since, even in its comments, gives \`CHECKSUM_MISMATCH\`. Publishing makes the version immutable, and it takes effect 10 s later. Publishing a published version with its revision and checksum changes nothing. A reviewed draft whose target has since changed, for example to an archived project, gives \`CONTRACT_VALIDATION_FAILED\`. An organization has at most \`TENANT_MAX_ACTIVE_CONTRACTS\` contracts with a published version, and an event type may be used by at most ${MAX_RULES_PER_EVENT_TYPE} rules of its contracts' current versions.`,
        params: contractParams,
        body: z.strictObject({
          version: z.int().min(1).max(2_147_483_647),
          revision: z
            .int()
            .min(1)
            .describe(
              "The revision you reviewed, which covers the text and its comments",
            ),
          checksum: z.string().regex(/^[0-9a-f]{64}$/),
          reviewerNote: note(1_000).optional(),
        }),
        response: { 200: contractVersion, default: errorEnvelope },
      },
    },
    async (request) =>
      (
        await publishVersion(
          database,
          actorOf(request),
          request.params.organizationId,
          request.params.contractId,
          request.body,
          { maxActiveContracts: config.TENANT_MAX_ACTIVE_CONTRACTS },
        )
      ).version,
  );
}
