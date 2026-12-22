// A strict JSON parser over UTF-8 bytes (RFC 8259), for ADR-0006.
//
// Unlike JSON.parse it keeps what the envelope rules need: every object member in order (so duplicate
// keys can be found), the exact text of every number, the byte span of every value, and whether a string
// contained `\u0000` or a lone surrogate escape. Those cases are recorded, not refused, because they
// reject one event rather than the whole request. Anything that is not JSON at all is refused.
//
// The parser is iterative, so deeply nested input cannot overflow the call stack. Containers deeper than
// `maxDepth` are checked for valid syntax but kept as empty placeholders marked `truncated`, so deep
// nesting costs no memory beyond that depth. Callers must reject anything holding a placeholder; the
// validator does, because every placeholder sits below a container that is already too deep.

export type JsonNode =
  ObjectNode | ArrayNode | StringNode | NumberNode | BooleanNode | NullNode;

interface Span {
  /** Offset of the value's first byte. */
  readonly start: number;
  /** Offset just after the value's last byte. */
  end: number;
}

export interface ObjectNode extends Span {
  readonly kind: "object";
  readonly members: Member[];
  /** Deeper than `maxDepth`: syntax checked, members not kept. */
  readonly truncated?: true;
}
export interface ArrayNode extends Span {
  readonly kind: "array";
  readonly items: JsonNode[];
  /** Deeper than `maxDepth`: syntax checked, items not kept. */
  readonly truncated?: true;
}
export interface StringNode extends Span {
  readonly kind: "string";
  readonly value: string;
  readonly hasNul: boolean;
  readonly hasLoneSurrogate: boolean;
}
export interface NumberNode extends Span {
  readonly kind: "number";
  /** The literal exactly as written, for example `1.0` or `2E+3`. */
  readonly text: string;
}
export interface BooleanNode extends Span {
  readonly kind: "boolean";
  readonly value: boolean;
}
export interface NullNode extends Span {
  readonly kind: "null";
}
export interface Member {
  readonly key: StringNode;
  readonly value: JsonNode;
}

export class JsonSyntaxError extends Error {
  readonly offset: number;
  constructor(message: string, offset: number) {
    super(`${message} at byte ${offset}`);
    this.name = "JsonSyntaxError";
    this.offset = offset;
  }
}

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

const QUOTE = 0x22;
const BACKSLASH = 0x5c;
const SIMPLE_ESCAPES: Record<number, string> = {
  34: '"',
  92: "\\",
  47: "/",
  98: "\b",
  102: "\f",
  110: "\n",
  114: "\r",
  116: "\t",
};

/**
 * Parses one JSON text. Throws JsonSyntaxError for invalid UTF-8 (including a byte order mark, which
 * RFC 8259 forbids senders to add) and for anything that is not JSON. The outermost container is at
 * depth 1.
 */
export function parseJson(
  bytes: Uint8Array,
  maxDepth = Number.POSITIVE_INFINITY,
): JsonNode {
  try {
    utf8.decode(bytes);
  } catch {
    throw new JsonSyntaxError("Invalid UTF-8", 0);
  }
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    throw new JsonSyntaxError("Byte order mark", 0);
  }
  return new Parser(bytes, maxDepth).parse();
}

type Frame =
  | { readonly node: ObjectNode; key: StringNode | undefined }
  | { readonly node: ArrayNode };

class Parser {
  private index = 0;
  private readonly stack: Frame[] = [];
  private readonly bytes: Uint8Array;
  private readonly maxDepth: number;

  constructor(bytes: Uint8Array, maxDepth: number) {
    this.bytes = bytes;
    this.maxDepth = maxDepth;
  }

  parse(): JsonNode {
    this.skipWhitespace();
    // `undefined` means a container was just opened and its first member or item comes next.
    let value = this.readValue();
    for (;;) {
      if (value === undefined) {
        const frame = this.top();
        this.skipWhitespace();
        const closing = frame.node.kind === "object" ? 0x7d : 0x5d;
        if (this.peek() === closing) {
          this.index++;
          value = this.close();
          continue;
        }
        if ("key" in frame) this.readKey(frame);
        value = this.readValue();
        continue;
      }
      const frame = this.stack.at(-1);
      if (frame === undefined) break;
      if ("key" in frame) {
        frame.node.members.push({ key: frame.key as StringNode, value });
        frame.key = undefined;
      } else {
        frame.node.items.push(value);
      }
      this.skipWhitespace();
      const next = this.peek();
      if (next === 0x2c) {
        this.index++;
        this.skipWhitespace();
        if ("key" in frame) this.readKey(frame);
        value = this.readValue();
      } else if (next === (frame.node.kind === "object" ? 0x7d : 0x5d)) {
        this.index++;
        value = this.close();
      } else {
        throw this.error("Expected , or the end of a container");
      }
    }
    this.skipWhitespace();
    if (this.index !== this.bytes.length)
      throw this.error("Unexpected data after the value");
    if (value === undefined) throw this.error("Internal parser state");
    return value;
  }

  private top(): Frame {
    const frame = this.stack.at(-1);
    if (frame === undefined) throw this.error("Internal parser state");
    return frame;
  }

  private close(): JsonNode {
    const frame = this.stack.pop();
    if (frame === undefined) throw this.error("Internal parser state");
    frame.node.end = this.index;
    return frame.node;
  }

  /**
   * Checks the syntax of a container too deep to keep, holding only one byte per open container, and
   * returns an empty placeholder for it.
   */
  private skipContainer(): JsonNode {
    const start = this.index;
    const outer = this.peek() === 0x7b ? "object" : "array";
    const open: number[] = [];
    const enter = () => {
      open.push(this.peek() as number);
      this.index++;
    };
    enter();
    let afterValue = false;
    for (;;) {
      this.skipWhitespace();
      const isObject = open.at(-1) === 0x7b;
      const closing = isObject ? 0x7d : 0x5d;
      if (this.peek() === closing) {
        this.index++;
        open.pop();
        if (open.length === 0) break;
        afterValue = true;
        continue;
      }
      if (afterValue) {
        if (this.peek() !== 0x2c) {
          throw this.error("Expected , or the end of a container");
        }
        this.index++;
        this.skipWhitespace();
      }
      if (isObject) this.readKey({ key: undefined });
      const next = this.peek();
      if (next === 0x7b || next === 0x5b) {
        enter();
        afterValue = false;
        continue;
      }
      if (this.readValue() === undefined)
        throw this.error("Internal parser state");
      afterValue = true;
    }
    const end = this.index;
    return outer === "object"
      ? { kind: "object", start, end, members: [], truncated: true }
      : { kind: "array", start, end, items: [], truncated: true };
  }

  private readKey(frame: { key: StringNode | undefined }): void {
    if (this.peek() !== QUOTE) throw this.error("Expected a member name");
    frame.key = this.readString();
    this.skipWhitespace();
    if (this.peek() !== 0x3a) throw this.error("Expected :");
    this.index++;
    this.skipWhitespace();
  }

  /** Reads a scalar, or opens a container and returns undefined. */
  private readValue(): JsonNode | undefined {
    const start = this.index;
    const byte = this.peek();
    if (
      (byte === 0x7b || byte === 0x5b) &&
      this.stack.length >= this.maxDepth
    ) {
      return this.skipContainer();
    }
    if (byte === 0x7b) {
      this.index++;
      this.stack.push({
        node: { kind: "object", start, end: start, members: [] },
        key: undefined,
      });
      return undefined;
    }
    if (byte === 0x5b) {
      this.index++;
      this.stack.push({
        node: { kind: "array", start, end: start, items: [] },
      });
      return undefined;
    }
    if (byte === QUOTE) return this.readString();
    if (byte === 0x2d || (byte !== undefined && byte >= 0x30 && byte <= 0x39)) {
      return this.readNumber();
    }
    if (this.matches("true"))
      return { kind: "boolean", start, end: this.index, value: true };
    if (this.matches("false"))
      return { kind: "boolean", start, end: this.index, value: false };
    if (this.matches("null")) return { kind: "null", start, end: this.index };
    throw this.error("Expected a value");
  }

  private matches(word: string): boolean {
    for (let offset = 0; offset < word.length; offset++) {
      if (this.bytes[this.index + offset] !== word.charCodeAt(offset))
        return false;
    }
    this.index += word.length;
    return true;
  }

  private readNumber(): NumberNode {
    const start = this.index;
    if (this.peek() === 0x2d) this.index++;
    if (this.peek() === 0x30) {
      this.index++;
    } else if (this.isDigit(this.peek())) {
      while (this.isDigit(this.peek())) this.index++;
    } else {
      throw this.error("Invalid number");
    }
    if (this.peek() === 0x2e) {
      this.index++;
      if (!this.isDigit(this.peek())) throw this.error("Invalid number");
      while (this.isDigit(this.peek())) this.index++;
    }
    if (this.peek() === 0x65 || this.peek() === 0x45) {
      this.index++;
      if (this.peek() === 0x2b || this.peek() === 0x2d) this.index++;
      if (!this.isDigit(this.peek())) throw this.error("Invalid number");
      while (this.isDigit(this.peek())) this.index++;
    }
    const text = utf8.decode(this.bytes.subarray(start, this.index));
    return { kind: "number", start, end: this.index, text };
  }

  private readString(): StringNode {
    const start = this.index;
    this.index++;
    let value = "";
    let hasNul = false;
    let hasLoneSurrogate = false;
    let runStart = this.index;
    for (;;) {
      const byte = this.peek();
      if (byte === undefined) throw this.error("Unterminated string");
      if (byte < 0x20)
        throw this.error("Unescaped control character in a string");
      if (byte === QUOTE) {
        value += utf8.decode(this.bytes.subarray(runStart, this.index));
        this.index++;
        return {
          kind: "string",
          start,
          end: this.index,
          value,
          hasNul,
          hasLoneSurrogate,
        };
      }
      if (byte !== BACKSLASH) {
        this.index++;
        continue;
      }
      value += utf8.decode(this.bytes.subarray(runStart, this.index));
      this.index++;
      const escapeByte = this.peek();
      const simple =
        escapeByte === undefined ? undefined : SIMPLE_ESCAPES[escapeByte];
      if (simple !== undefined) {
        value += simple;
        this.index++;
      } else if (escapeByte === 0x75) {
        this.index++;
        const unit = this.readHex4();
        if (unit === 0) hasNul = true;
        if (unit >= 0xd800 && unit <= 0xdbff && this.peek() === BACKSLASH) {
          const save = this.index;
          this.index++;
          if (this.peek() === 0x75) {
            this.index++;
            const low = this.readHex4();
            if (low >= 0xdc00 && low <= 0xdfff) {
              value += String.fromCharCode(unit, low);
              runStart = this.index;
              continue;
            }
          }
          this.index = save;
        }
        if (unit >= 0xd800 && unit <= 0xdfff) hasLoneSurrogate = true;
        value += String.fromCharCode(unit);
      } else {
        throw this.error("Invalid escape");
      }
      runStart = this.index;
    }
  }

  private readHex4(): number {
    let unit = 0;
    for (let count = 0; count < 4; count++) {
      const byte = this.peek();
      const digit =
        byte === undefined
          ? -1
          : byte >= 0x30 && byte <= 0x39
            ? byte - 0x30
            : byte >= 0x61 && byte <= 0x66
              ? byte - 0x57
              : byte >= 0x41 && byte <= 0x46
                ? byte - 0x37
                : -1;
      if (digit < 0) throw this.error("Invalid \\u escape");
      unit = unit * 16 + digit;
      this.index++;
    }
    return unit;
  }

  private skipWhitespace(): void {
    for (;;) {
      const byte = this.peek();
      if (byte === 0x20 || byte === 0x09 || byte === 0x0a || byte === 0x0d)
        this.index++;
      else return;
    }
  }

  private isDigit(byte: number | undefined): boolean {
    return byte !== undefined && byte >= 0x30 && byte <= 0x39;
  }

  private peek(): number | undefined {
    return this.bytes[this.index];
  }

  private error(message: string): JsonSyntaxError {
    return new JsonSyntaxError(message, this.index);
  }
}
