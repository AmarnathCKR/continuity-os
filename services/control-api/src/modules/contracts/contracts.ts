// Contracts and their versions (ADR-0013, sections 5 to 8; ADR-0015). Documents are parsed and checked by
// @continuityos/contract-schema; this module adds what needs the database: the target, the contract's
// identity, the version number, the limits, and publishing only what was reviewed.
import {
  type Json,
  MAX_DOCUMENT_BYTES,
  type Problem,
  parseContract,
  positionsIn,
} from "@continuityos/contract-schema";
import { sql } from "kysely";
import { type Actor, recordAudit } from "../../audit.ts";
import { authorizeRead, authorizeWrite } from "../../auth/authorization.ts";
import type { TenantDatabase, Tx } from "../../database.ts";
import { AppError } from "../../errors.ts";
import type { Idempotency } from "../../idempotency.ts";
import { type CursorSigner, toPage } from "../../pagination.ts";

/** ADR-0013, section 8. */
export const MAX_VERSIONS_PER_CONTRACT = 100;
/** Contracts of any state per organization, so that drafts cannot grow without bound. */
export const MAX_CONTRACTS_PER_ORGANIZATION = 1_000;
/** An event type may appear in at most this many rules of an organization's current versions. */
export const MAX_RULES_PER_EVENT_TYPE = 20;
/** ADR-0013, section 6. */
const ALLOWED_ENVIRONMENT_KINDS = ["sandbox", "development", "test"];

export type ContractProblem = Problem | ContractCheckProblem;
/** Problems that need the database or the contract, beyond the document itself. */
interface ContractCheckProblem {
  readonly code:
    | "TARGET_NOT_FOUND"
    | "TARGET_NOT_ALLOWED"
    | "TARGET_ARCHIVED"
    | "TARGET_CHANGED"
    | "NAME_CHANGED"
    | "VERSION_MISMATCH"
    // A draft saved with problems that have since gone, such as a target registered later. Saving it
    // again stores its normalized form, so that it can be published.
    | "SAVE_AGAIN";
  readonly path: string;
  readonly line: number;
  readonly column: number;
}

export interface VersionSummary {
  readonly version: number;
  readonly revision: number;
  readonly valid: boolean;
}

export interface Contract {
  readonly id: string;
  readonly name: string;
  readonly projectId: string;
  readonly systemId: string;
  readonly environmentId: string;
  readonly process: string;
  /** The target's current registered slugs and name, so that no other read is needed to show them. */
  readonly target: {
    readonly project: string;
    readonly system: string;
    readonly environment: string;
    readonly process: string;
  };
  readonly createdBy: string;
  readonly createdAt: string;
  /** The version in force from its effective time, if any. */
  readonly published: {
    readonly version: number;
    readonly checksum: string;
    readonly effectiveAt: string;
  } | null;
  readonly draft: VersionSummary | null;
}

export interface ContractVersion {
  readonly id: string;
  readonly contractId: string;
  readonly version: number;
  readonly state: "draft" | "published";
  readonly revision: number;
  /** Whether the document validates. Only a valid draft can be published. */
  readonly valid: boolean;
  readonly checksum: string | null;
  readonly changeSummary: string | null;
  readonly createdBy: string;
  readonly createdAt: string;
  readonly updatedBy: string;
  readonly updatedAt: string;
  readonly publishedBy: string | null;
  readonly publishedAt: string | null;
  readonly effectiveAt: string | null;
  readonly reviewerNote: string | null;
}

export interface ContractVersionDetail extends ContractVersion {
  /** The author's text, as written. Untrusted: shown as text, never interpreted. */
  readonly source: string;
  readonly document: { readonly [name: string]: Json } | null;
  readonly problems: ContractProblem[];
}

const CONTRACT_COLUMNS = [
  "id",
  "name",
  "project_id",
  "system_id",
  "environment_id",
  "process",
  "created_by",
  "created_at",
] as const;

interface ContractRow {
  id: string;
  name: string;
  project_id: string;
  system_id: string;
  environment_id: string;
  process: string;
  created_by: string;
  created_at: Date;
}

const VERSION_COLUMNS = [
  "id",
  "contract_id",
  "version",
  "state",
  "revision",
  "checksum",
  "change_summary",
  "created_by",
  "created_at",
  "updated_by",
  "updated_at",
  "published_by",
  "published_at",
  "effective_at",
  "reviewer_note",
] as const;

interface VersionRow {
  id: string;
  contract_id: string;
  version: number;
  state: "draft" | "published";
  revision: number;
  checksum: string | null;
  change_summary: string | null;
  created_by: string;
  created_at: Date;
  updated_by: string;
  updated_at: Date;
  published_by: string | null;
  published_at: Date | null;
  effective_at: Date | null;
  reviewer_note: string | null;
}

const toVersion = (row: VersionRow): ContractVersion => ({
  id: row.id,
  contractId: row.contract_id,
  version: row.version,
  state: row.state,
  revision: row.revision,
  valid: row.checksum !== null,
  checksum: row.checksum,
  changeSummary: row.change_summary,
  createdBy: row.created_by,
  createdAt: row.created_at.toISOString(),
  updatedBy: row.updated_by,
  updatedAt: row.updated_at.toISOString(),
  publishedBy: row.published_by,
  publishedAt: row.published_at?.toISOString() ?? null,
  effectiveAt: row.effective_at?.toISOString() ?? null,
  reviewerNote: row.reviewer_note,
});

interface Target {
  readonly project_id: string;
  readonly system_id: string;
  readonly environment_id: string;
  readonly process: string;
}

type Locate = (
  code: ContractCheckProblem["code"],
  path: string,
) => ContractCheckProblem;

/** Locates problems in `source` by their nearest value, parsing it once, and only if one is needed. */
function locator(source: string): Locate {
  let positions: ReturnType<typeof positionsIn> | undefined;
  return (code, path) => {
    positions ??= positionsIn(source);
    return { code, path, ...positions(path) };
  };
}

/**
 * Resolves a document's target from registered slugs and names in this organization only. Something in
 * another organization is not found, like something that does not exist (ADR-0013, section 6).
 */
async function resolveTarget(
  tx: Tx,
  organizationId: string,
  at: Locate,
  target: {
    project: string;
    system: string;
    environment: string;
    process: string;
  },
): Promise<{ target?: Target; problems: ContractCheckProblem[] }> {
  const found = await tx
    .selectFrom("projects")
    .leftJoin("systems", (join) =>
      join
        .onRef("systems.tenant_id", "=", "projects.tenant_id")
        .onRef("systems.project_id", "=", "projects.id")
        .on("systems.slug", "=", target.system),
    )
    .leftJoin("environments", (join) =>
      join
        .onRef("environments.tenant_id", "=", "systems.tenant_id")
        .onRef("environments.system_id", "=", "systems.id")
        .on("environments.name", "=", target.environment),
    )
    .select([
      "projects.id as project_id",
      "projects.status as project_status",
      "systems.id as system_id",
      "systems.status as system_status",
      "environments.id as environment_id",
      "environments.kind as kind",
    ])
    .where("projects.tenant_id", "=", organizationId)
    .where("projects.slug", "=", target.project)
    .executeTakeFirst();
  if (!found)
    return {
      problems: [at("TARGET_NOT_FOUND", "/spec/target/project")],
    };
  if (found.system_id === null)
    return {
      problems: [at("TARGET_NOT_FOUND", "/spec/target/system")],
    };
  if (found.environment_id === null || found.kind === null)
    return {
      problems: [at("TARGET_NOT_FOUND", "/spec/target/environment")],
    };
  // As the registry refuses new children of an archived project or system (ADR-0004, section 11).
  if (found.project_status === "archived")
    return { problems: [at("TARGET_ARCHIVED", "/spec/target/project")] };
  if (found.system_status === "archived")
    return { problems: [at("TARGET_ARCHIVED", "/spec/target/system")] };
  if (!ALLOWED_ENVIRONMENT_KINDS.includes(found.kind))
    return {
      problems: [at("TARGET_NOT_ALLOWED", "/spec/target/environment")],
    };
  return {
    target: {
      project_id: found.project_id,
      system_id: found.system_id,
      environment_id: found.environment_id,
      process: target.process,
    },
    problems: [],
  };
}

interface Checked {
  readonly problems: ContractProblem[];
  readonly normalized?: { readonly [name: string]: Json };
  readonly checksum?: string;
  readonly target?: Target;
}

/**
 * Checks a document for a contract: the document itself, then its version number, its name and its
 * target against the contract's, or, for a new contract, the target alone. A document with problems is
 * stored without a normalized form, so it cannot be published.
 */
async function check(
  tx: Tx,
  organizationId: string,
  source: string,
  expected: { version: number; contract?: ContractRow },
): Promise<Checked> {
  if (Buffer.byteLength(source, "utf8") > MAX_DOCUMENT_BYTES)
    return {
      problems: [{ code: "DOCUMENT_TOO_LARGE", path: "", line: 1, column: 1 }],
    };
  const parsed = parseContract(source);
  if (!parsed.ok) return { problems: [...parsed.problems] };
  const metadata = parsed.normalized.metadata as {
    name: string;
    version: number;
  };
  const spec = parsed.normalized.spec as {
    target: {
      project: string;
      system: string;
      environment: string;
      process: string;
    };
  };
  const problems: ContractProblem[] = [];
  const at = locator(source);
  if (metadata.version !== expected.version)
    problems.push(at("VERSION_MISMATCH", "/metadata/version"));
  const contract = expected.contract;
  if (contract !== undefined && metadata.name !== contract.name)
    problems.push(at("NAME_CHANGED", "/metadata/name"));
  const resolved = await resolveTarget(tx, organizationId, at, spec.target);
  problems.push(...resolved.problems);
  if (contract !== undefined && resolved.target !== undefined) {
    const changed = (
      [
        ["project", resolved.target.project_id !== contract.project_id],
        ["system", resolved.target.system_id !== contract.system_id],
        [
          "environment",
          resolved.target.environment_id !== contract.environment_id,
        ],
        ["process", resolved.target.process !== contract.process],
      ] as const
    ).filter(([, differs]) => differs);
    for (const [field] of changed)
      problems.push(at("TARGET_CHANGED", `/spec/target/${field}`));
  }
  if (problems.length > 0) return { problems };
  return {
    problems,
    normalized: parsed.normalized,
    checksum: parsed.checksum,
    ...(resolved.target && { target: resolved.target }),
  };
}

const invalid = (problems: ContractProblem[]) =>
  new AppError("CONTRACT_VALIDATION_FAILED", { details: problems });

/** Advisory lock class for contracts. Class 1 is the relay's leadership, 2 agent credentials. */
const LOCK_CLASS = 3;

/**
 * Finds a contract. With `lock`, waits for any other save or publish of it first: they take turns, so
 * the next version number, the one-draft rule and the checksum check hold. A row lock would need an
 * UPDATE grant on contracts, which the control API does not have, so a transaction-level advisory lock
 * on the contract's ID is taken instead. A hash collision only makes two contracts wait for each other.
 */
async function findContract(
  tx: Tx,
  organizationId: string,
  contractId: string,
  lock?: "lock",
): Promise<ContractRow> {
  const row = await tx
    .selectFrom("contracts")
    .select(CONTRACT_COLUMNS)
    .where("tenant_id", "=", organizationId)
    .where("id", "=", contractId)
    .executeTakeFirst();
  if (!row) throw new AppError("NOT_FOUND");
  if (lock)
    await sql`SELECT pg_advisory_xact_lock(${LOCK_CLASS}, hashtext(${row.id}::text))`.execute(
      tx,
    );
  return row;
}

/** The published version in force and the draft, for each contract. */
async function summaries(
  tx: Tx,
  organizationId: string,
  rows: readonly ContractRow[],
): Promise<Contract[]> {
  const ids = rows.map((row) => row.id);
  if (ids.length === 0) return [];
  const published = await tx
    .selectFrom("contract_versions")
    .select(["contract_id", "version", "checksum", "effective_at"])
    .distinctOn("contract_id")
    .where("tenant_id", "=", organizationId)
    .where("contract_id", "in", ids)
    .where("state", "=", "published")
    .orderBy("contract_id")
    .orderBy("version", "desc")
    .execute();
  const drafts = await tx
    .selectFrom("contract_versions")
    .select(["contract_id", "version", "revision", "checksum"])
    .where("tenant_id", "=", organizationId)
    .where("contract_id", "in", ids)
    .where("state", "=", "draft")
    .execute();
  const targets = await tx
    .selectFrom("contracts")
    .innerJoin("projects", (join) =>
      join
        .onRef("projects.tenant_id", "=", "contracts.tenant_id")
        .onRef("projects.id", "=", "contracts.project_id"),
    )
    .innerJoin("systems", (join) =>
      join
        .onRef("systems.tenant_id", "=", "contracts.tenant_id")
        .onRef("systems.id", "=", "contracts.system_id"),
    )
    .innerJoin("environments", (join) =>
      join
        .onRef("environments.tenant_id", "=", "contracts.tenant_id")
        .onRef("environments.id", "=", "contracts.environment_id"),
    )
    .select([
      "contracts.id as id",
      "projects.slug as project",
      "systems.slug as system",
      "environments.name as environment",
    ])
    .where("contracts.tenant_id", "=", organizationId)
    .where("contracts.id", "in", ids)
    .execute();
  const targetOf = new Map(targets.map((row) => [row.id, row]));
  const publishedOf = new Map(published.map((row) => [row.contract_id, row]));
  const draftOf = new Map(drafts.map((row) => [row.contract_id, row]));
  return rows.map((row) => {
    const current = publishedOf.get(row.id);
    const draft = draftOf.get(row.id);
    return {
      id: row.id,
      name: row.name,
      projectId: row.project_id,
      systemId: row.system_id,
      environmentId: row.environment_id,
      process: row.process,
      target: {
        project: targetOf.get(row.id)?.project ?? "",
        system: targetOf.get(row.id)?.system ?? "",
        environment: targetOf.get(row.id)?.environment ?? "",
        process: row.process,
      },
      createdBy: row.created_by,
      createdAt: row.created_at.toISOString(),
      published:
        current?.checksum && current.effective_at
          ? {
              version: current.version,
              checksum: current.checksum,
              effectiveAt: current.effective_at.toISOString(),
            }
          : null,
      draft: draft
        ? {
            version: draft.version,
            revision: draft.revision,
            valid: draft.checksum !== null,
          }
        : null,
    };
  });
}

const PG_UNIQUE = "23505";
const pgCode = (error: unknown) =>
  typeof error === "object" && error !== null && "code" in error
    ? String((error as { code: unknown }).code)
    : undefined;

/**
 * Creates a contract and its first draft. The document must validate, so that the target it names can
 * be resolved and fixed for good; later drafts may be invalid but keep that target.
 *
 * Lock order (ADR-0004, section 3): organization, caller's membership, idempotency key.
 */
export function createContract(
  database: TenantDatabase,
  idempotency: Idempotency,
  actor: Actor,
  organizationId: string,
  input: { source: string; changeSummary?: string | undefined },
  key: string,
): Promise<{ contract: Contract; status: number; replayed: boolean }> {
  return authorizeWrite(
    database,
    {
      userId: actor.userId,
      organizationId,
      permission: "contracts:write",
      lockOrganization: true,
    },
    async (tx) => {
      const result = await idempotency.run(
        tx,
        { tenantId: organizationId, userId: actor.userId },
        {
          key,
          operation: "createContract",
          input: {
            source: input.source,
            changeSummary: input.changeSummary ?? null,
          },
        },
        async () => {
          const checked = await check(tx, organizationId, input.source, {
            version: 1,
          });
          if (
            checked.problems.length > 0 ||
            !checked.target ||
            !checked.normalized
          )
            throw invalid(checked.problems);
          const { count } = await tx
            .selectFrom("contracts")
            .select((eb) => eb.fn.countAll<string>().as("count"))
            .where("tenant_id", "=", organizationId)
            .executeTakeFirstOrThrow();
          if (Number(count) >= MAX_CONTRACTS_PER_ORGANIZATION)
            throw new AppError("CONTRACT_LIMIT_REACHED");
          const name = (checked.normalized.metadata as { name: string }).name;
          let row: ContractRow;
          try {
            row = await tx
              .insertInto("contracts")
              .values({
                tenant_id: organizationId,
                ...checked.target,
                name,
                created_by: actor.userId,
              })
              .returning(CONTRACT_COLUMNS)
              .executeTakeFirstOrThrow();
          } catch (error) {
            if (pgCode(error) === PG_UNIQUE)
              throw new AppError("CONTRACT_EXISTS");
            throw error;
          }
          const version = await tx
            .insertInto("contract_versions")
            .values({
              tenant_id: organizationId,
              contract_id: row.id,
              version: 1,
              source: input.source,
              document: JSON.stringify(checked.normalized),
              checksum: checked.checksum ?? null,
              change_summary: input.changeSummary ?? null,
              created_by: actor.userId,
              updated_by: actor.userId,
            })
            .returning(["id", "revision", "checksum"])
            .executeTakeFirstOrThrow();
          await recordAudit(tx, actor, {
            tenantId: organizationId,
            action: "contract.created",
            resourceType: "contract",
            resourceId: row.id,
            references: {
              projectId: row.project_id,
              environmentId: row.environment_id,
              versionId: version.id,
              version: "1",
              revision: String(version.revision),
              checksum: version.checksum,
            },
          });
          const [contract] = await summaries(tx, organizationId, [row]);
          return { status: 201, body: contract as Contract };
        },
      );
      return {
        contract: result.body,
        status: result.status,
        replayed: result.replayed,
      };
    },
  );
}

/**
 * Saves the contract's draft, or starts the next version's draft. Saving an existing draft needs the
 * revision it read (specification section 11.5). A document with problems is saved, without a
 * normalized form, and its problems are returned. Each save is audited.
 */
export function saveDraft(
  database: TenantDatabase,
  actor: Actor,
  organizationId: string,
  contractId: string,
  version: number,
  input: {
    source: string;
    changeSummary?: string | undefined;
    revision?: number | undefined;
  },
): Promise<{ version: ContractVersionDetail; created: boolean }> {
  return authorizeWrite(
    database,
    { userId: actor.userId, organizationId, permission: "contracts:write" },
    async (tx) => {
      // Saves of one contract take turns, so the next version number and the one-draft rule hold.
      const contract = await findContract(
        tx,
        organizationId,
        contractId,
        "lock",
      );
      if (Buffer.byteLength(input.source, "utf8") > MAX_DOCUMENT_BYTES)
        throw invalid([
          { code: "DOCUMENT_TOO_LARGE", path: "", line: 1, column: 1 },
        ]);
      const versions = await tx
        .selectFrom("contract_versions")
        .select(["id", "version", "state", "revision"])
        .where("tenant_id", "=", organizationId)
        .where("contract_id", "=", contractId)
        .execute();
      const existing = versions.find((row) => row.version === version);
      const checked = await check(tx, organizationId, input.source, {
        version,
        contract,
      });
      const content = {
        source: input.source,
        document: checked.normalized
          ? JSON.stringify(checked.normalized)
          : null,
        checksum: checked.checksum ?? null,
        change_summary: input.changeSummary ?? null,
        updated_by: actor.userId,
      };

      let row: VersionRow | undefined;
      let created = false;
      if (existing !== undefined) {
        if (existing.state !== "draft") throw new AppError("VERSION_CONFLICT");
        if (
          input.revision === undefined ||
          input.revision !== existing.revision
        )
          throw new AppError("REVISION_CONFLICT");
        row = await tx
          .updateTable("contract_versions")
          .set({
            ...content,
            revision: existing.revision + 1,
            updated_at: new Date(),
          })
          .where("tenant_id", "=", organizationId)
          .where("id", "=", existing.id)
          .where("revision", "=", existing.revision)
          .where("state", "=", "draft")
          .returning(VERSION_COLUMNS)
          .executeTakeFirst();
        if (!row) throw new AppError("REVISION_CONFLICT");
      } else {
        const latest = Math.max(0, ...versions.map((v) => v.version));
        if (versions.some((v) => v.state === "draft") || version !== latest + 1)
          throw new AppError("VERSION_CONFLICT");
        // A revision belongs to an existing draft; a new one starts at 1.
        if (input.revision !== undefined)
          throw new AppError("VALIDATION_FAILED", {
            details: [{ path: "body.revision", code: "unexpected" }],
          });
        if (latest >= MAX_VERSIONS_PER_CONTRACT)
          throw new AppError("VERSION_LIMIT_REACHED");
        row = await tx
          .insertInto("contract_versions")
          .values({
            tenant_id: organizationId,
            contract_id: contractId,
            version,
            ...content,
            created_by: actor.userId,
          })
          .returning(VERSION_COLUMNS)
          .executeTakeFirstOrThrow();
        created = true;
      }
      await recordAudit(tx, actor, {
        tenantId: organizationId,
        action: "contract_version.saved",
        resourceType: "contract_version",
        resourceId: row.id,
        references: {
          contractId,
          version: String(row.version),
          revision: String(row.revision),
          checksum: row.checksum,
        },
      });
      return {
        created,
        version: {
          ...toVersion(row),
          source: input.source,
          document: checked.normalized ?? null,
          problems: checked.problems,
        },
      };
    },
  );
}

/**
 * Checks a document without saving it. With a contract, as a version of it: by default its draft, or
 * the next version. Without one, as a new contract.
 */
export function validateDocument(
  database: TenantDatabase,
  userId: string,
  organizationId: string,
  input: {
    source: string;
    contractId?: string | undefined;
    version?: number | undefined;
  },
): Promise<{
  valid: boolean;
  problems: ContractProblem[];
  checksum: string | null;
  document: { readonly [name: string]: Json } | null;
}> {
  return authorizeRead(
    database,
    { userId, organizationId, permission: "contracts:write" },
    async (tx) => {
      let expected: { version: number; contract?: ContractRow } = {
        version: input.version ?? 1,
      };
      if (input.contractId !== undefined) {
        const contract = await findContract(
          tx,
          organizationId,
          input.contractId,
        );
        const versions = await tx
          .selectFrom("contract_versions")
          .select(["version", "state"])
          .where("tenant_id", "=", organizationId)
          .where("contract_id", "=", contract.id)
          .execute();
        const draft = versions.find((row) => row.state === "draft");
        const next = Math.max(0, ...versions.map((row) => row.version)) + 1;
        expected = {
          version: input.version ?? draft?.version ?? next,
          contract,
        };
      }
      const checked = await check(tx, organizationId, input.source, expected);
      return {
        valid: checked.problems.length === 0,
        problems: checked.problems,
        checksum: checked.checksum ?? null,
        document: checked.normalized ?? null,
      };
    },
  );
}

/** The event types each rule of a normalized document uses. */
function ruleEventTypes(document: unknown): string[] {
  const invariants =
    (document as { spec?: { invariants?: unknown[] } })?.spec?.invariants ?? [];
  const types: string[] = [];
  for (const invariant of invariants) {
    const evaluation = (invariant as { evaluation?: Record<string, unknown> })
      .evaluation;
    if (!evaluation) continue;
    const used = new Set<string>();
    if (typeof evaluation.eventType === "string")
      used.add(evaluation.eventType);
    const start = (evaluation.startsWhen as { eventType?: unknown } | undefined)
      ?.eventType;
    if (typeof start === "string") used.add(start);
    if (Array.isArray(evaluation.mustReachOneOf))
      for (const end of evaluation.mustReachOneOf)
        if (typeof end === "string") used.add(end);
    types.push(...used);
  }
  return types;
}

/**
 * Publishes a draft that was reviewed with `checksum` (ADR-0013, section 5). The draft must still have
 * that checksum, validate, and name the contract's target. Publishing a published version with the
 * same checksum changes nothing. The database then refuses any other change in the same update, records
 * the session's user as publisher, and sets the version effective 10 s later (ADR-0014, section 3).
 *
 * Lock order: organization (for the limits), caller's membership, then the contract.
 */
export function publishVersion(
  database: TenantDatabase,
  actor: Actor,
  organizationId: string,
  contractId: string,
  input: {
    version: number;
    revision: number;
    checksum: string;
    reviewerNote?: string | undefined;
  },
  limits: { maxActiveContracts: number },
): Promise<{ version: ContractVersion; changed: boolean }> {
  return authorizeWrite(
    database,
    {
      userId: actor.userId,
      organizationId,
      permission: "contracts:publish",
      lockOrganization: true,
    },
    async (tx) => {
      const contract = await findContract(
        tx,
        organizationId,
        contractId,
        "lock",
      );
      const found = await tx
        .selectFrom("contract_versions")
        .select([...VERSION_COLUMNS, "source"])
        .where("tenant_id", "=", organizationId)
        .where("contract_id", "=", contractId)
        .where("version", "=", input.version)
        .executeTakeFirst();
      if (!found) throw new AppError("NOT_FOUND");
      const reviewed =
        found.revision === input.revision && found.checksum === input.checksum;
      if (found.state === "published") {
        if (!reviewed) throw new AppError("VERSION_CONFLICT");
        return { version: toVersion(found), changed: false };
      }
      // First what was reviewed: the revision, which covers the author's text and comments, and the
      // checksum of its rules. A draft changed since is 409 whatever it now holds.
      if (!reviewed) throw new AppError("CHECKSUM_MISMATCH");
      // Then whether the reviewed draft can still be published: its target may have changed since.
      const checked = await check(tx, organizationId, found.source, {
        version: found.version,
        contract,
      });
      if (checked.problems.length > 0) throw invalid(checked.problems);
      if (checked.checksum !== input.checksum)
        throw new AppError("CHECKSUM_MISMATCH");

      const { published: alreadyPublished, active } = await tx
        .selectFrom("contract_versions")
        .select((eb) => [
          eb.fn.count<string>("contract_id").distinct().as("active"),
          sql<boolean>`bool_or(contract_id = ${contractId})`.as("published"),
        ])
        .where("tenant_id", "=", organizationId)
        .where("state", "=", "published")
        .executeTakeFirstOrThrow();
      if (!alreadyPublished && Number(active) >= limits.maxActiveContracts)
        throw new AppError("CONTRACT_LIMIT_REACHED");
      // The database counts the other contracts' rules per event type, so that only counts leave it.
      const counts = await sql<{ type: string; rules: string }>`
        WITH current AS (
          SELECT DISTINCT ON (contract_id) document FROM continuityos.contract_versions
          WHERE tenant_id = ${organizationId} AND state = 'published' AND contract_id <> ${contractId}
          ORDER BY contract_id, version DESC
        )
        SELECT used.type, count(*) AS rules
        FROM current, jsonb_array_elements(current.document -> 'spec' -> 'invariants') AS rule(value),
          LATERAL (
            SELECT DISTINCT type FROM (
              SELECT rule.value -> 'evaluation' ->> 'eventType'
              UNION ALL SELECT rule.value -> 'evaluation' -> 'startsWhen' ->> 'eventType'
              UNION ALL SELECT jsonb_array_elements_text(
                coalesce(rule.value -> 'evaluation' -> 'mustReachOneOf', '[]'::jsonb))
            ) AS named(type)
            WHERE type IS NOT NULL
          ) AS used
        GROUP BY used.type`.execute(tx);
      const uses = new Map(
        counts.rows.map((row) => [row.type, Number(row.rules)]),
      );
      for (const type of ruleEventTypes(checked.normalized))
        uses.set(type, (uses.get(type) ?? 0) + 1);
      if ([...uses.values()].some((count) => count > MAX_RULES_PER_EVENT_TYPE))
        throw new AppError("RULE_LIMIT_REACHED");

      let published: VersionRow | undefined;
      try {
        published = await tx
          .updateTable("contract_versions")
          .set({
            state: "published",
            reviewer_note: input.reviewerNote ?? null,
          })
          .where("tenant_id", "=", organizationId)
          .where("id", "=", found.id)
          .where("state", "=", "draft")
          .where("revision", "=", input.revision)
          .where("checksum", "=", input.checksum)
          .returning(VERSION_COLUMNS)
          .executeTakeFirst();
      } catch (error) {
        // The database's own checks, which the ones above should have made unreachable.
        if (pgCode(error) === "42501") throw new AppError("FORBIDDEN");
        if (pgCode(error) === "55000") throw new AppError("PROCESSING_TIMEOUT");
        throw error;
      }
      if (!published) throw new AppError("CHECKSUM_MISMATCH");
      await recordAudit(tx, actor, {
        tenantId: organizationId,
        action: "contract_version.published",
        resourceType: "contract_version",
        resourceId: published.id,
        references: {
          contractId,
          version: String(published.version),
          revision: String(published.revision),
          checksum: published.checksum,
          author: published.updated_by,
        },
      });
      return { version: toVersion(published), changed: true };
    },
  );
}

/** Contracts of an organization, newest first. */
export function listContracts(
  database: TenantDatabase,
  cursors: CursorSigner,
  userId: string,
  organizationId: string,
  query: {
    limit: number;
    cursor?: string | undefined;
    projectId?: string | undefined;
    systemId?: string | undefined;
  },
): Promise<{ items: Contract[]; nextCursor: string | null }> {
  const filters = {
    projectId: query.projectId?.toLowerCase(),
    systemId: query.systemId?.toLowerCase(),
  };
  const scope = {
    operation: "listContracts",
    owner: organizationId,
    sort: "-id",
    filters,
  };
  const before =
    query.cursor === undefined
      ? undefined
      : cursors.decode(scope, query.cursor);
  return authorizeRead(
    database,
    { userId, organizationId, permission: "contracts:read" },
    async (tx) => {
      let rows = tx
        .selectFrom("contracts")
        .select(CONTRACT_COLUMNS)
        .where("tenant_id", "=", organizationId)
        .orderBy("id", "desc")
        .limit(query.limit + 1);
      if (filters.projectId !== undefined)
        rows = rows.where("project_id", "=", filters.projectId);
      if (filters.systemId !== undefined)
        rows = rows.where("system_id", "=", filters.systemId);
      if (before !== undefined) rows = rows.where("id", "<", before);
      const found = await rows.execute();
      const page = toPage(found, query.limit, (id) =>
        cursors.encode(scope, id),
      );
      return {
        items: await summaries(tx, organizationId, page.items),
        nextCursor: page.nextCursor,
      };
    },
  );
}

export function getContract(
  database: TenantDatabase,
  userId: string,
  organizationId: string,
  contractId: string,
): Promise<Contract> {
  return authorizeRead(
    database,
    { userId, organizationId, permission: "contracts:read" },
    async (tx) => {
      const row = await findContract(tx, organizationId, contractId);
      const [contract] = await summaries(tx, organizationId, [row]);
      return contract as Contract;
    },
  );
}

/** A contract's versions, newest first. */
export function listVersions(
  database: TenantDatabase,
  cursors: CursorSigner,
  userId: string,
  organizationId: string,
  contractId: string,
  query: { limit: number; cursor?: string | undefined },
): Promise<{ items: ContractVersion[]; nextCursor: string | null }> {
  const scope = {
    operation: "listContractVersions",
    owner: `${organizationId}/${contractId}`,
    sort: "-version",
    filters: {},
  };
  const before =
    query.cursor === undefined
      ? undefined
      : cursors.decode(scope, query.cursor);
  return authorizeRead(
    database,
    { userId, organizationId, permission: "contracts:read" },
    async (tx) => {
      await findContract(tx, organizationId, contractId);
      let rows = tx
        .selectFrom("contract_versions")
        .select(VERSION_COLUMNS)
        .where("tenant_id", "=", organizationId)
        .where("contract_id", "=", contractId)
        .orderBy("version", "desc")
        .limit(query.limit + 1);
      if (before !== undefined)
        rows = rows.where("version", "<", Number(before));
      const found = (await rows.execute()).map(toVersion);
      const items = found.slice(0, query.limit);
      const last = items.at(-1);
      return {
        items,
        nextCursor:
          found.length > query.limit && last
            ? cursors.encode(scope, String(last.version))
            : null,
      };
    },
  );
}

/** One version with its text, its normalized document, and its problems as of now. */
export function getVersion(
  database: TenantDatabase,
  userId: string,
  organizationId: string,
  contractId: string,
  version: number,
): Promise<ContractVersionDetail> {
  return authorizeRead(
    database,
    { userId, organizationId, permission: "contracts:read" },
    async (tx) => {
      const contract = await findContract(tx, organizationId, contractId);
      const row = await tx
        .selectFrom("contract_versions")
        .select([...VERSION_COLUMNS, "source", "document"])
        .where("tenant_id", "=", organizationId)
        .where("contract_id", "=", contractId)
        .where("version", "=", version)
        .executeTakeFirst();
      if (!row) throw new AppError("NOT_FOUND");
      // A published version's document is what was published; a draft's problems are checked again,
      // because its target may have changed since it was saved.
      const problems =
        row.state === "published"
          ? []
          : (await check(tx, organizationId, row.source, { version, contract }))
              .problems;
      if (
        row.state === "draft" &&
        problems.length === 0 &&
        row.checksum === null
      )
        problems.push({ code: "SAVE_AGAIN", path: "", line: 1, column: 1 });
      return {
        ...toVersion(row),
        // As of now, so that it agrees with the problems listed.
        valid: problems.length === 0 && row.checksum !== null,
        source: row.source,
        document:
          (row.document as { readonly [name: string]: Json } | null) ?? null,
        problems,
      };
    },
  );
}
