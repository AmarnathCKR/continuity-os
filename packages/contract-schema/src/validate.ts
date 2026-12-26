// Checks a parsed document against ADR-0013 and builds its normalized form in the same pass. The JSON
// Schemas in ../schemas describe the same rules; schemas.test.ts keeps the two in step.
//
// Normalization (ADR-0013, section 4): paths as `data.…`, durations as milliseconds in fields named …Ms,
// and defaults filled in. Member order does not matter here; canonical.ts sorts it.
import { isEventType, isPlainText } from "@continuityos/event-schema/grammar";
import type { Json } from "./canonical.ts";
import { type Entry, type Node, pointer } from "./document.ts";
import {
  MAX_PROBLEMS,
  type Problem,
  type ProblemCode,
  problemAt,
} from "./problems.ts";

export const API_VERSION = "continuityos.io/v1alpha1";
export const KIND = "BusinessContinuityContract";

const SLUG = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const LABEL_KEY = /^[a-z0-9]([a-z0-9._/-]{0,61}[a-z0-9])?$/;
// Shapes only; the number of segments, their length and the size of a duration are checked separately, so
// that exceeding them is OUT_OF_RANGE rather than INVALID_VALUE.
const DATA_PATH = /^(payload|data)((\.[A-Za-z0-9_-]+)+)$/;
const DURATION = /^(0|[1-9][0-9]*)(ms|s|m|h)$/;
const MAX_PATH_SEGMENTS = 8;
const MAX_SEGMENT_LENGTH = 64;
const MAX_DURATION_DIGITS = 9;
// Names that reach a JavaScript object's prototype if code ever walks event data by these segments.
const FORBIDDEN_SEGMENTS = new Set(["__proto__", "constructor", "prototype"]);
const UNIT_MS = { ms: 1, s: 1_000, m: 60_000, h: 3_600_000 } as const;

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;

const SEVERITIES = ["critical", "high", "medium", "low"] as const;
const OPERATORS = ["less_than_or_equal", "less_than"] as const;
const RECOVERY_MODES = [
  "disabled",
  "proposal_only",
  "approved_execution",
] as const;
const RESERVED_RULE_TYPES = new Set(["expression", "state_transition"]);

export const LIMITS = {
  labels: 16,
  eventSources: 32,
  invariants: 20,
  mustReachOneOf: 8,
  threshold: 1_000,
  objectiveCount: 1_000,
  maxConcurrentRuns: 10,
  version: 2_147_483_647,
  lateness: { min: 10 * SECOND, max: 10 * MINUTE, default: 30 * SECOND },
  window: { min: SECOND, max: 24 * HOUR },
} as const;

type JsonObject = { [name: string]: Json };

class Checker {
  readonly problems: Problem[] = [];

  report(
    code: ProblemCode,
    path: string,
    at: Node | Entry["keyPosition"],
  ): void {
    if (this.problems.length >= MAX_PROBLEMS) return;
    const position = "kind" in at ? at.position : at;
    this.problems.push(problemAt(code, path, position));
  }

  /** The entries of a map with exactly the allowed fields; reports unknown and missing ones. */
  fields(
    node: Node,
    path: string,
    required: readonly string[],
    optional: readonly string[],
  ): Map<string, Node> | undefined {
    if (node.kind !== "map") {
      this.report("WRONG_TYPE", path, node);
      return undefined;
    }
    const allowed = new Set([...required, ...optional]);
    const found = new Map<string, Node>();
    for (const entry of node.entries) {
      if (allowed.has(entry.key)) found.set(entry.key, entry.value);
      else
        this.report(
          "FIELD_UNKNOWN",
          pointer(path, entry.key),
          entry.keyPosition,
        );
    }
    for (const name of required)
      if (!found.has(name))
        this.report("FIELD_REQUIRED", pointer(path, name), node);
    return found;
  }

  string(node: Node, path: string): string | undefined {
    if (node.kind !== "string") {
      this.report("WRONG_TYPE", path, node);
      return undefined;
    }
    return node.value;
  }

  plain(
    node: Node,
    path: string,
    min: number,
    max: number,
  ): string | undefined {
    const value = this.string(node, path);
    if (value === undefined) return undefined;
    if (!isPlainText(value, min, max)) {
      this.report(
        isPlainText(value, 0, Number.MAX_SAFE_INTEGER)
          ? "OUT_OF_RANGE"
          : "INVALID_VALUE",
        path,
        node,
      );
      return undefined;
    }
    return value;
  }

  matching(
    node: Node,
    path: string,
    pattern: RegExp,
    maxLength: number,
  ): string | undefined {
    const value = this.string(node, path);
    if (value === undefined) return undefined;
    if (!pattern.test(value)) {
      this.report("INVALID_VALUE", path, node);
      return undefined;
    }
    if (value.length > maxLength) {
      this.report("OUT_OF_RANGE", path, node);
      return undefined;
    }
    return value;
  }

  oneOf<T extends string>(
    node: Node,
    path: string,
    values: readonly T[],
  ): T | undefined {
    const value = this.string(node, path);
    if (value === undefined) return undefined;
    if (!(values as readonly string[]).includes(value)) {
      this.report("INVALID_VALUE", path, node);
      return undefined;
    }
    return value as T;
  }

  constant(node: Node, path: string, expected: string): string | undefined {
    return this.oneOf(node, path, [expected]);
  }

  integer(
    node: Node,
    path: string,
    min: number,
    max: number,
  ): number | undefined {
    if (node.kind !== "int") {
      this.report("WRONG_TYPE", path, node);
      return undefined;
    }
    if (node.value < BigInt(min) || node.value > BigInt(max)) {
      this.report("OUT_OF_RANGE", path, node);
      return undefined;
    }
    return Number(node.value);
  }

  boolean(node: Node, path: string): boolean | undefined {
    if (node.kind !== "bool") {
      this.report("WRONG_TYPE", path, node);
      return undefined;
    }
    return node.value;
  }

  /** A duration such as `30s`, in milliseconds, within [min, max]. */
  duration(
    node: Node,
    path: string,
    min: number,
    max: number,
  ): number | undefined {
    const value = this.string(node, path);
    if (value === undefined) return undefined;
    const match = DURATION.exec(value);
    if (match === null) {
      this.report("INVALID_VALUE", path, node);
      return undefined;
    }
    if ((match[1] ?? "").length > MAX_DURATION_DIGITS) {
      this.report("OUT_OF_RANGE", path, node);
      return undefined;
    }
    const ms = Number(match[1]) * UNIT_MS[match[2] as keyof typeof UNIT_MS];
    if (ms < min || ms > max) {
      this.report("OUT_OF_RANGE", path, node);
      return undefined;
    }
    return ms;
  }

  /** A path into an event's data, stored as `data.…`. */
  dataPath(node: Node, path: string): string | undefined {
    const value = this.string(node, path);
    if (value === undefined) return undefined;
    const match = DATA_PATH.exec(value);
    const segments = (match?.[2] ?? "").slice(1).split(".");
    if (match === null || segments.some((s) => FORBIDDEN_SEGMENTS.has(s))) {
      this.report("INVALID_VALUE", path, node);
      return undefined;
    }
    if (
      segments.length > MAX_PATH_SEGMENTS ||
      segments.some((s) => s.length > MAX_SEGMENT_LENGTH)
    ) {
      this.report("OUT_OF_RANGE", path, node);
      return undefined;
    }
    return `data${match[2]}`;
  }

  eventType(node: Node, path: string): string | undefined {
    const value = this.string(node, path);
    if (value === undefined) return undefined;
    if (!isEventType(value)) {
      this.report("INVALID_VALUE", path, node);
      return undefined;
    }
    return value;
  }

  sequence(
    node: Node,
    path: string,
    min: number,
    max: number,
  ): readonly Node[] | undefined {
    if (node.kind !== "seq") {
      this.report("WRONG_TYPE", path, node);
      return undefined;
    }
    if (node.items.length < min || node.items.length > max) {
      this.report("OUT_OF_RANGE", path, node);
      return undefined;
    }
    return node.items;
  }
}

/** Sets `name` on `target` when `value` is defined. */
function put(target: JsonObject, name: string, value: Json | undefined): void {
  if (value !== undefined) target[name] = value;
}

function metadata(c: Checker, node: Node): JsonObject {
  const out: JsonObject = {};
  const f = c.fields(
    node,
    "/metadata",
    ["name", "version", "owner"],
    ["displayName", "labels"],
  );
  if (f === undefined) return out;
  const get = (name: string) => f.get(name);
  const name = get("name");
  if (name) put(out, "name", c.matching(name, "/metadata/name", SLUG, 63));
  const version = get("version");
  if (version)
    put(
      out,
      "version",
      c.integer(version, "/metadata/version", 1, LIMITS.version),
    );
  const owner = get("owner");
  if (owner) put(out, "owner", c.plain(owner, "/metadata/owner", 1, 120));
  const displayName = get("displayName");
  if (displayName)
    put(
      out,
      "displayName",
      c.plain(displayName, "/metadata/displayName", 1, 120),
    );
  const labels: JsonObject = {};
  const labelsNode = get("labels");
  if (labelsNode) {
    if (labelsNode.kind !== "map")
      c.report("WRONG_TYPE", "/metadata/labels", labelsNode);
    else {
      if (labelsNode.entries.length > LIMITS.labels)
        c.report("OUT_OF_RANGE", "/metadata/labels", labelsNode);
      for (const entry of labelsNode.entries) {
        const path = pointer("/metadata/labels", entry.key);
        if (!LABEL_KEY.test(entry.key)) {
          c.report("INVALID_VALUE", path, entry.keyPosition);
          continue;
        }
        put(labels, entry.key, c.plain(entry.value, path, 1, 63));
      }
    }
  }
  out.labels = labels;
  return out;
}

function target(c: Checker, node: Node): JsonObject {
  const out: JsonObject = {};
  const f = c.fields(
    node,
    "/spec/target",
    ["project", "system", "environment", "process"],
    [],
  );
  if (f === undefined) return out;
  const project = f.get("project");
  if (project)
    put(out, "project", c.matching(project, "/spec/target/project", SLUG, 63));
  const system = f.get("system");
  if (system)
    put(out, "system", c.matching(system, "/spec/target/system", SLUG, 63));
  const environment = f.get("environment");
  if (environment)
    put(
      out,
      "environment",
      c.matching(environment, "/spec/target/environment", SLUG, 63),
    );
  const process = f.get("process");
  if (process)
    put(out, "process", c.matching(process, "/spec/target/process", SLUG, 63));
  return out;
}

// `types` is undefined when the list itself is unusable, so that rules are not also reported as unlisted.
function eventSources(
  c: Checker,
  node: Node,
): { out: Json[]; types: Set<string> | undefined } {
  const out: Json[] = [];
  const types = new Set<string>();
  const items = c.sequence(node, "/spec/eventSources", 1, LIMITS.eventSources);
  if (items === undefined) return { out, types: undefined };
  items.forEach((item, index) => {
    const path = pointer("/spec/eventSources", index);
    const f = c.fields(item, path, ["type"], []);
    const typeNode = f?.get("type");
    if (!typeNode) return;
    const type = c.eventType(typeNode, `${path}/type`);
    if (type === undefined) return;
    if (types.has(type)) c.report("DUPLICATE_VALUE", `${path}/type`, typeNode);
    types.add(type);
    out.push({ type });
  });
  return { out, types };
}

function correlation(c: Checker, node: Node): JsonObject {
  const out: JsonObject = {};
  const f = c.fields(
    node,
    "/spec/correlation",
    ["primaryKey", "aggregateKey"],
    ["allowedLateness"],
  );
  if (f === undefined) return out;
  const primaryKey = f.get("primaryKey");
  if (primaryKey)
    put(
      out,
      "primaryKey",
      c.constant(primaryKey, "/spec/correlation/primaryKey", "correlationid"),
    );
  const aggregateKey = f.get("aggregateKey");
  if (aggregateKey)
    put(
      out,
      "aggregateKey",
      c.dataPath(aggregateKey, "/spec/correlation/aggregateKey"),
    );
  const lateness = f.get("allowedLateness");
  put(
    out,
    "allowedLatenessMs",
    lateness
      ? c.duration(
          lateness,
          "/spec/correlation/allowedLateness",
          LIMITS.lateness.min,
          LIMITS.lateness.max,
        )
      : LIMITS.lateness.default,
  );
  return out;
}

function objectives(c: Checker, node: Node | undefined): JsonObject {
  const out: JsonObject = {
    maxDuplicatePayments: 0,
    maxInventoryOversell: 0,
    acknowledgedEventLoss: 0,
  };
  if (node === undefined) return out;
  const counts = [
    "maxDuplicatePayments",
    "maxInventoryOversell",
    "acknowledgedEventLoss",
  ];
  const f = c.fields(
    node,
    "/spec/objectives",
    [],
    ["completionWithin", ...counts],
  );
  if (f === undefined) return out;
  const within = f.get("completionWithin");
  if (within)
    put(
      out,
      "completionWithinMs",
      c.duration(
        within,
        "/spec/objectives/completionWithin",
        LIMITS.window.min,
        LIMITS.window.max,
      ),
    );
  for (const name of counts) {
    const value = f.get(name);
    if (value)
      put(
        out,
        name,
        c.integer(value, `/spec/objectives/${name}`, 0, LIMITS.objectiveCount),
      );
  }
  return out;
}

function listed(
  c: Checker,
  types: Set<string> | undefined,
  type: string | undefined,
  path: string,
  node: Node,
): void {
  if (types !== undefined && type !== undefined && !types.has(type))
    c.report("EVENT_TYPE_NOT_LISTED", path, node);
}

function evaluation(
  c: Checker,
  node: Node,
  path: string,
  aggregateKey: string | undefined,
  types: Set<string> | undefined,
): Json | undefined {
  if (node.kind !== "map") {
    c.report("WRONG_TYPE", path, node);
    return undefined;
  }
  const typeEntry = node.entries.find((entry) => entry.key === "type");
  if (typeEntry === undefined) {
    c.report("FIELD_REQUIRED", `${path}/type`, node);
    return undefined;
  }
  const typePath = `${path}/type`;
  const type = c.string(typeEntry.value, typePath);
  if (type === undefined) return undefined;
  if (RESERVED_RULE_TYPES.has(type)) {
    c.report("RULE_TYPE_NOT_SUPPORTED", typePath, typeEntry.value);
    return undefined;
  }
  if (type === "aggregate_count") {
    const f = c.fields(
      node,
      path,
      ["type", "eventType", "operator", "threshold", "window"],
      ["groupBy"],
    );
    if (f === undefined) return undefined;
    const out: JsonObject = { type };
    const eventTypeNode = f.get("eventType");
    if (eventTypeNode) {
      const eventType = c.eventType(eventTypeNode, `${path}/eventType`);
      listed(c, types, eventType, `${path}/eventType`, eventTypeNode);
      put(out, "eventType", eventType);
    }
    const groupBy = f.get("groupBy");
    put(
      out,
      "groupBy",
      groupBy ? c.dataPath(groupBy, `${path}/groupBy`) : aggregateKey,
    );
    const operator = f.get("operator");
    if (operator)
      put(out, "operator", c.oneOf(operator, `${path}/operator`, OPERATORS));
    const threshold = f.get("threshold");
    if (threshold)
      put(
        out,
        "threshold",
        c.integer(threshold, `${path}/threshold`, 0, LIMITS.threshold),
      );
    // "Fewer than 0" can never hold, and "fewer than 1" is already "at most 0".
    if (threshold && out.operator === "less_than" && out.threshold === 0) {
      c.report("OUT_OF_RANGE", `${path}/threshold`, threshold);
      delete out.threshold;
    }
    const window = f.get("window");
    if (window)
      put(
        out,
        "windowMs",
        c.duration(
          window,
          `${path}/window`,
          LIMITS.window.min,
          LIMITS.window.max,
        ),
      );
    return out;
  }
  if (type === "temporal_sequence") {
    const f = c.fields(
      node,
      path,
      ["type", "startsWhen", "mustReachOneOf", "within"],
      [],
    );
    if (f === undefined) return undefined;
    const out: JsonObject = { type };
    let start: string | undefined;
    const startsWhen = f.get("startsWhen");
    if (startsWhen) {
      const s = c.fields(startsWhen, `${path}/startsWhen`, ["eventType"], []);
      const eventTypeNode = s?.get("eventType");
      if (eventTypeNode) {
        start = c.eventType(eventTypeNode, `${path}/startsWhen/eventType`);
        listed(c, types, start, `${path}/startsWhen/eventType`, eventTypeNode);
        if (start !== undefined) out.startsWhen = { eventType: start };
      }
    }
    const ends = f.get("mustReachOneOf");
    if (ends) {
      const items = c.sequence(
        ends,
        `${path}/mustReachOneOf`,
        1,
        LIMITS.mustReachOneOf,
      );
      const endTypes: string[] = [];
      items?.forEach((item, index) => {
        const itemPath = pointer(`${path}/mustReachOneOf`, index);
        const endType = c.eventType(item, itemPath);
        if (endType === undefined) return;
        listed(c, types, endType, itemPath, item);
        // A start event would satisfy its own rule, and a repeated type says nothing new.
        if (endTypes.includes(endType))
          c.report("DUPLICATE_VALUE", itemPath, item);
        else if (endType === start) c.report("INVALID_VALUE", itemPath, item);
        endTypes.push(endType);
      });
      out.mustReachOneOf = endTypes;
    }
    const within = f.get("within");
    if (within)
      put(
        out,
        "withinMs",
        c.duration(
          within,
          `${path}/within`,
          LIMITS.window.min,
          LIMITS.window.max,
        ),
      );
    return out;
  }
  c.report("INVALID_VALUE", typePath, typeEntry.value);
  return undefined;
}

function invariants(
  c: Checker,
  node: Node,
  aggregateKey: string | undefined,
  types: Set<string> | undefined,
): Json[] {
  const out: Json[] = [];
  const ids = new Set<string>();
  const items = c.sequence(node, "/spec/invariants", 1, LIMITS.invariants);
  items?.forEach((item, index) => {
    const path = pointer("/spec/invariants", index);
    const f = c.fields(
      item,
      path,
      ["id", "severity", "evaluation"],
      ["description"],
    );
    if (f === undefined) return;
    const invariant: JsonObject = {};
    const idNode = f.get("id");
    if (idNode) {
      const id = c.matching(idNode, `${path}/id`, SLUG, 63);
      if (id !== undefined && ids.has(id))
        c.report("DUPLICATE_VALUE", `${path}/id`, idNode);
      if (id !== undefined) ids.add(id);
      put(invariant, "id", id);
    }
    const description = f.get("description");
    if (description)
      put(
        invariant,
        "description",
        c.plain(description, `${path}/description`, 1, 500),
      );
    const severity = f.get("severity");
    if (severity)
      put(
        invariant,
        "severity",
        c.oneOf(severity, `${path}/severity`, SEVERITIES),
      );
    const evaluationNode = f.get("evaluation");
    if (evaluationNode)
      put(
        invariant,
        "evaluation",
        evaluation(
          c,
          evaluationNode,
          `${path}/evaluation`,
          aggregateKey,
          types,
        ),
      );
    out.push(invariant);
  });
  return out;
}

function recovery(c: Checker, node: Node): JsonObject {
  const out: JsonObject = { maxConcurrentRuns: 2 };
  const f = c.fields(
    node,
    "/spec/recovery",
    ["mode", "requireHumanApproval"],
    ["policyRef", "maxConcurrentRuns"],
  );
  if (f === undefined) return out;
  const mode = f.get("mode");
  if (mode)
    put(out, "mode", c.oneOf(mode, "/spec/recovery/mode", RECOVERY_MODES));
  const approval = f.get("requireHumanApproval");
  if (approval) {
    const value = c.boolean(approval, "/spec/recovery/requireHumanApproval");
    // The initial release always requires a person to approve recovery (specification section 9.2).
    if (value === false)
      c.report(
        "INVALID_VALUE",
        "/spec/recovery/requireHumanApproval",
        approval,
      );
    if (value === true) out.requireHumanApproval = true;
  }
  const policyRef = f.get("policyRef");
  if (policyRef)
    put(
      out,
      "policyRef",
      c.matching(policyRef, "/spec/recovery/policyRef", SLUG, 63),
    );
  const runs = f.get("maxConcurrentRuns");
  if (runs)
    put(
      out,
      "maxConcurrentRuns",
      c.integer(
        runs,
        "/spec/recovery/maxConcurrentRuns",
        1,
        LIMITS.maxConcurrentRuns,
      ),
    );
  return out;
}

export type CheckResult =
  | { readonly ok: true; readonly normalized: JsonObject }
  | { readonly ok: false; readonly problems: readonly Problem[] };

/** Checks a parsed document and returns its normalized form, or every problem up to MAX_PROBLEMS. */
export function checkDocument(root: Node): CheckResult {
  const c = new Checker();
  const out: JsonObject = {};
  const f = c.fields(root, "", ["apiVersion", "kind", "metadata", "spec"], []);
  if (f !== undefined) {
    const apiVersion = f.get("apiVersion");
    if (apiVersion)
      put(
        out,
        "apiVersion",
        c.constant(apiVersion, "/apiVersion", API_VERSION),
      );
    const kind = f.get("kind");
    if (kind) put(out, "kind", c.constant(kind, "/kind", KIND));
    const metadataNode = f.get("metadata");
    if (metadataNode) out.metadata = metadata(c, metadataNode);
    const specNode = f.get("spec");
    if (specNode) {
      const spec: JsonObject = {};
      const s = c.fields(
        specNode,
        "/spec",
        ["target", "eventSources", "correlation", "invariants", "recovery"],
        ["objectives"],
      );
      if (s !== undefined) {
        const targetNode = s.get("target");
        if (targetNode) spec.target = target(c, targetNode);
        const sourcesNode = s.get("eventSources");
        const sources = sourcesNode
          ? eventSources(c, sourcesNode)
          : { out: [], types: undefined };
        spec.eventSources = sources.out;
        const correlationNode = s.get("correlation");
        const correlationOut = correlationNode
          ? correlation(c, correlationNode)
          : undefined;
        if (correlationOut) spec.correlation = correlationOut;
        spec.objectives = objectives(c, s.get("objectives"));
        const invariantsNode = s.get("invariants");
        if (invariantsNode)
          spec.invariants = invariants(
            c,
            invariantsNode,
            correlationOut?.aggregateKey as string | undefined,
            sources.types,
          );
        const recoveryNode = s.get("recovery");
        if (recoveryNode) spec.recovery = recovery(c, recoveryNode);
      }
      out.spec = spec;
    }
  }
  return c.problems.length > 0
    ? { ok: false, problems: c.problems }
    : { ok: true, normalized: out };
}
