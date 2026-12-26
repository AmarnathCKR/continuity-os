// Turns contract text into a small tree with positions (ADR-0013, section 1). YAML and JSON go through the
// same parser and the same limits: JSON is YAML 1.2 under its core schema.
//
// Nothing here builds JavaScript objects from the document. The tree is checked for aliases, anchors, tags,
// directives, depth and malformed strings before it is converted, so a hostile document costs a few linear
// passes over at most MAX_DOCUMENT_BYTES and yields at most MAX_PROBLEMS problems.

import { isPlainText } from "@continuityos/event-schema/grammar";
import {
  isAlias,
  isMap,
  isScalar,
  isSeq,
  LineCounter,
  parseDocument,
  visit,
  type Node as YamlNode,
} from "yaml";
import {
  MAX_PROBLEMS,
  type Problem,
  type ProblemCode,
  problemAt,
} from "./problems.ts";

export const MAX_DOCUMENT_BYTES = 64 * 1024;
export const MAX_DEPTH = 16;

export interface Position {
  readonly line: number;
  readonly column: number;
}

export type Node =
  | {
      readonly kind: "map";
      readonly entries: readonly Entry[];
      readonly position: Position;
    }
  | {
      readonly kind: "seq";
      readonly items: readonly Node[];
      readonly position: Position;
    }
  | {
      readonly kind: "string";
      readonly value: string;
      readonly position: Position;
    }
  | {
      readonly kind: "int";
      readonly value: bigint;
      readonly position: Position;
    }
  | {
      readonly kind: "float";
      readonly value: number;
      readonly position: Position;
    }
  | {
      readonly kind: "bool";
      readonly value: boolean;
      readonly position: Position;
    }
  | { readonly kind: "null"; readonly position: Position };

export interface Entry {
  readonly key: string;
  readonly keyPosition: Position;
  readonly value: Node;
}

export type DocumentResult =
  | { readonly ok: true; readonly root: Node }
  | { readonly ok: false; readonly problems: readonly Problem[] };

// The tags of YAML 1.2's core schema. Any other explicit tag, including `!custom` and `!!binary`, is refused.
const CORE_TAGS = new Set(
  ["str", "int", "float", "bool", "null", "map", "seq"].map(
    (name) => `tag:yaml.org,2002:${name}`,
  ),
);

const START: Position = { line: 1, column: 1 };

function failure(problem: Problem): DocumentResult {
  return { ok: false, problems: [problem] };
}

// The default tag handle, the only one a document may use: a `%TAG` directive could make a core-looking
// `!!` tag mean something else.
const DEFAULT_TAG_HANDLES = JSON.stringify({ "!!": "tag:yaml.org,2002:" });

/**
 * The offset of the first character the stored text must not hold: C0 controls other than tab, line feed
 * and carriage return, DEL, C1 controls, line and paragraph separators, format characters such as
 * bidirectional overrides, and the noncharacters U+FFFE and U+FFFF. A byte order mark is allowed only
 * first. Comments are checked too, because the author's text is stored and shown to the publisher.
 */
function firstForbiddenCharacter(text: string): number | undefined {
  let offset = 0;
  for (const character of text) {
    const code = character.codePointAt(0) ?? 0;
    const allowed =
      code === 0x09 ||
      code === 0x0a ||
      code === 0x0d ||
      (code === 0xfeff && offset === 0) ||
      (code !== 0xfffe && code !== 0xffff && isPlainText(character, 1, 1));
    if (!allowed) return offset;
    offset += character.length;
  }
  return undefined;
}

/** Parses contract text. Refuses anything outside ADR-0013's YAML subset. */
export function parseText(text: string): DocumentResult {
  if (Buffer.byteLength(text, "utf8") > MAX_DOCUMENT_BYTES)
    return failure(problemAt("DOCUMENT_TOO_LARGE", "", START));
  if (!text.isWellFormed())
    return failure(problemAt("INVALID_STRING", "", START));

  const lines = new LineCounter();
  // uniqueKeys is off because yaml compares each new key with every earlier one, which is quadratic in the
  // number of keys. convert() finds repeated keys with a set instead.
  const document = parseDocument(text, {
    version: "1.2",
    schema: "core",
    uniqueKeys: false,
    merge: false,
    intAsBigInt: true,
    strict: true,
    prettyErrors: false,
    lineCounter: lines,
  });
  const at = (offset: number | undefined): Position => {
    const { line, col } = lines.linePos(offset ?? 0);
    return { line, column: col };
  };

  const forbidden = firstForbiddenCharacter(text);
  if (forbidden !== undefined)
    return failure(problemAt("INVALID_CHARACTER", "", at(forbidden)));

  const [error] = document.errors;
  if (error !== undefined) {
    const code =
      error.code === "MULTIPLE_DOCS"
        ? "MULTIPLE_DOCUMENTS"
        : error.code === "RESOURCE_EXHAUSTION"
          ? "TOO_DEEP"
          : "YAML_SYNTAX";
    return failure(problemAt(code, "", at(error.pos[0])));
  }
  const directive = document.warnings.find((w) => w.code === "BAD_DIRECTIVE");
  if (
    document.directives.yaml.explicit ||
    JSON.stringify(document.directives.tags) !== DEFAULT_TAG_HANDLES ||
    directive !== undefined
  )
    return failure(
      problemAt("DIRECTIVE_NOT_ALLOWED", "", at(directive?.pos[0] ?? 0)),
    );

  let refused: Problem | undefined;
  visit(document, (_key, node) => {
    if (node === null) return undefined;
    if (isAlias(node)) {
      refused = problemAt("ALIAS_NOT_ALLOWED", "", at(node.range?.[0]));
      return visit.BREAK;
    }
    const yamlNode = node as YamlNode;
    if (yamlNode.anchor !== undefined) {
      refused = problemAt("ALIAS_NOT_ALLOWED", "", at(yamlNode.range?.[0]));
      return visit.BREAK;
    }
    if (yamlNode.tag !== undefined && !CORE_TAGS.has(yamlNode.tag)) {
      refused = problemAt("TAG_NOT_ALLOWED", "", at(yamlNode.range?.[0]));
      return visit.BREAK;
    }
    return undefined;
  });
  if (refused !== undefined) return failure(refused);

  const converter = new Converter(at);
  const root = converter.convert(document.contents, "", 1);
  return converter.problems.length > 0
    ? { ok: false, problems: converter.problems }
    : { ok: true, root };
}

// A key is written into a path only if it is short and plain, so that a path never carries the document's
// text: no line breaks, markup, bidirectional controls or long strings. Any other key appears as `*`.
const SHOWN_KEY = /^[A-Za-z0-9._-]{1,64}$/;

/** JSON Pointer to a child (RFC 6901). Keys that cannot be shown become `*`. */
export function pointer(parent: string, segment: string | number): string {
  if (typeof segment === "number") return `${parent}/${segment}`;
  return `${parent}/${SHOWN_KEY.test(segment) ? segment : "*"}`;
}

class Converter {
  readonly problems: Problem[] = [];
  private readonly at: (offset: number | undefined) => Position;

  constructor(at: (offset: number | undefined) => Position) {
    this.at = at;
  }

  private report(code: ProblemCode, path: string, position: Position): void {
    if (this.problems.length < MAX_PROBLEMS)
      this.problems.push(problemAt(code, path, position));
  }

  private get full(): boolean {
    return this.problems.length >= MAX_PROBLEMS;
  }

  convert(node: unknown, path: string, depth: number): Node {
    const range = (node as YamlNode | null)?.range;
    const position = this.at(range?.[0]);
    if (node === null || node === undefined || this.full)
      return { kind: "null", position };
    if (depth > MAX_DEPTH && (isMap(node) || isSeq(node))) {
      this.report("TOO_DEEP", path, position);
      return { kind: "null", position };
    }
    if (isMap(node)) {
      const entries: Entry[] = [];
      const seen = new Set<string>();
      for (const pair of node.items) {
        if (this.full) break;
        const key = pair.key;
        const keyPosition = this.at(
          (key as YamlNode | null)?.range?.[0] ?? range?.[0],
        );
        if (!isScalar(key) || typeof key.value !== "string") {
          this.report("KEY_NOT_STRING", path, keyPosition);
          continue;
        }
        if (!key.value.isWellFormed()) {
          this.report("INVALID_STRING", path, keyPosition);
          continue;
        }
        if (seen.has(key.value)) {
          this.report("DUPLICATE_KEY", path, keyPosition);
          continue;
        }
        seen.add(key.value);
        entries.push({
          key: key.value,
          keyPosition,
          value: this.convert(pair.value, pointer(path, key.value), depth + 1),
        });
      }
      return { kind: "map", entries, position };
    }
    if (isSeq(node)) {
      const items: Node[] = [];
      for (const [index, item] of node.items.entries()) {
        if (this.full) break;
        items.push(this.convert(item, pointer(path, index), depth + 1));
      }
      return { kind: "seq", items, position };
    }
    if (isScalar(node)) {
      const value = node.value;
      if (typeof value === "string") {
        // An escape such as "\uD800" can produce a lone surrogate from well-formed text.
        if (!value.isWellFormed())
          this.report("INVALID_STRING", path, position);
        return { kind: "string", value, position };
      }
      if (typeof value === "bigint") return { kind: "int", value, position };
      if (typeof value === "number") return { kind: "float", value, position };
      if (typeof value === "boolean") return { kind: "bool", value, position };
      if (value === null) return { kind: "null", position };
    }
    // Unreachable under the core schema with tags checked above; refused rather than trusted.
    this.report("TAG_NOT_ALLOWED", path, position);
    return { kind: "null", position };
  }
}

/**
 * A lookup of positions by JSON Pointer, from one parse: the position of the value at a path, or of its
 * nearest ancestor that exists, so that problems found outside this package (an unknown target, a version
 * that does not match) still point at a line. The start of the document when the text does not parse.
 */
export function positionsIn(text: string): (path: string) => Position {
  const parsed = parseText(text);
  if (!parsed.ok) return () => START;
  const root = parsed.root;
  return (path) => {
    let node: Node = root;
    for (const raw of path.split("/").slice(1)) {
      const segment = raw.replaceAll("~1", "/").replaceAll("~0", "~");
      const next: Node | undefined =
        node.kind === "map"
          ? node.entries.find((entry) => entry.key === segment)?.value
          : node.kind === "seq" && /^(0|[1-9][0-9]*)$/.test(segment)
            ? node.items[Number(segment)]
            : undefined;
      if (next === undefined) break;
      node = next;
    }
    return node.position;
  };
}

/** One position; see positionsIn, which parses once for any number of paths. */
export function positionOf(text: string, path: string): Position {
  return positionsIn(text)(path);
}
