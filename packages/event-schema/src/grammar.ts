// The attribute grammars of ADR-0006, section 2. Each is a small pure function so that the Go
// validator can mirror it exactly; the shared fixtures hold both to the same answers.
import formatCharacters from "../data/format-characters.json" with {
  type: "json",
};

const FORMAT_RANGES: readonly (readonly [number, number])[] =
  formatCharacters.ranges.map(
    ([first = "0", last = "0"]) =>
      [Number.parseInt(first, 16), Number.parseInt(last, 16)] as const,
  );

/** Number of Unicode code points. */
export function codePointLength(value: string): number {
  let length = 0;
  for (const _ of value) length++;
  return length;
}

function isExcludedFromPlainText(codePoint: number): boolean {
  if (codePoint <= 0x1f || (codePoint >= 0x7f && codePoint <= 0x9f))
    return true;
  if (codePoint === 0x2028 || codePoint === 0x2029) return true;
  return FORMAT_RANGES.some(
    ([first, last]) => codePoint >= first && codePoint <= last,
  );
}

/** Plain text of `min` to `max` code points: no control, format, line or paragraph separators. */
export function isPlainText(value: string, min: number, max: number): boolean {
  let length = 0;
  for (const character of value) {
    if (isExcludedFromPlainText(character.codePointAt(0) ?? 0)) return false;
    if (++length > max) return false;
  }
  return length >= min && length <= max;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** A UUID in canonical lowercase form. */
export function isCanonicalUuid(value: string): boolean {
  return UUID.test(value);
}

const EVENT_TYPE = /^[a-z0-9._-]{1,128}$/;

export function isEventType(value: string): boolean {
  return EVENT_TYPE.test(value) && value.includes(".");
}

const TRACEPARENT = /^00-([0-9a-f]{32})-([0-9a-f]{16})-[0-9a-f]{2}$/;

/** A W3C Trace Context version 00 header whose trace and parent IDs are not all zeros. */
export function isTraceparent(value: string): boolean {
  const match = TRACEPARENT.exec(value);
  return (
    match !== null &&
    !/^0+$/.test(match[1] ?? "") &&
    !/^0+$/.test(match[2] ?? "")
  );
}

const SCHEME = /^[A-Za-z][A-Za-z0-9+.-]*$/;
const URI_CHARACTERS = /^[A-Za-z0-9\-._~!$&'()*+,;=:@/?#[\]%]*$/;
const PERCENT = /%(?![0-9A-Fa-f]{2})/;
const IP_LITERAL =
  /^(?:[0-9A-Fa-f:.]+|v[0-9A-Fa-f]+\.[A-Za-z0-9\-._~!$&'()*+,;=:]+)$/;

/**
 * A URI-reference (RFC 3986), or an absolute URI when `absolute` is set. ASCII only. This checks the
 * structure below, not every detail of RFC 3986: IP literals are checked by their characters only.
 *
 * 1. Every character is unreserved, a sub-delimiter, one of `: @ / ? # [ ] %`, and every `%` starts a
 *    two-digit hex escape. At most one `#`.
 * 2. If a `:` comes before the first `/`, `?` or `#`, everything before it must be a valid scheme.
 *    Otherwise the reference is relative (and not allowed when `absolute` is set).
 * 3. If what follows starts with `//`, the authority runs to the next `/`, `?` or `#`. It holds at most
 *    one `@`. After it comes either `[IP literal]` or a host without `:`, `[` or `]`, then optionally `:`
 *    and digits only.
 * 4. `[` and `]` appear nowhere else.
 */
export function isUriReference(value: string, absolute = false): boolean {
  if (!URI_CHARACTERS.test(value) || PERCENT.test(value)) return false;
  if (value.indexOf("#") !== value.lastIndexOf("#")) return false;

  let rest = value;
  const delimiter = rest.search(/[/?#]/);
  const colon = rest.indexOf(":");
  if (colon >= 0 && (delimiter < 0 || colon < delimiter)) {
    if (!SCHEME.test(rest.slice(0, colon))) return false;
    rest = rest.slice(colon + 1);
  } else if (absolute) {
    return false;
  }

  if (!rest.startsWith("//")) return !/[[\]]/.test(rest);
  const authorityEnd = rest.slice(2).search(/[/?#]/);
  const authority =
    authorityEnd < 0 ? rest.slice(2) : rest.slice(2, 2 + authorityEnd);
  const after = authorityEnd < 0 ? "" : rest.slice(2 + authorityEnd);
  if (/[[\]]/.test(after)) return false;

  const at = authority.indexOf("@");
  if (at !== authority.lastIndexOf("@")) return false;
  if (/[[\]]/.test(authority.slice(0, at + 1))) return false;
  const hostAndPort = authority.slice(at + 1);
  let port: string;
  if (hostAndPort.startsWith("[")) {
    const close = hostAndPort.indexOf("]");
    if (close < 0 || !IP_LITERAL.test(hostAndPort.slice(1, close)))
      return false;
    port = hostAndPort.slice(close + 1);
  } else {
    const portStart = hostAndPort.indexOf(":");
    const host = portStart < 0 ? hostAndPort : hostAndPort.slice(0, portStart);
    if (/[[\]]/.test(host)) return false;
    port = portStart < 0 ? "" : hostAndPort.slice(portStart);
  }
  return port === "" || /^:[0-9]*$/.test(port);
}

const TIME =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(?:(Z)|([+-])(\d{2}):(\d{2}))$/;

/** 0001-01-01T00:00:00Z and 9999-12-31T23:59:59.999999Z in microseconds since the epoch. */
const FIRST_UTC_MICROS = -62_135_596_800_000_000n;
const LAST_UTC_MICROS = 253_402_300_799_999_999n;

const DAYS_IN_MONTH = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

export interface ParsedTime {
  /** Microseconds since 1970-01-01T00:00:00Z; any digits beyond microseconds are dropped. */
  readonly epochMicros: bigint;
}

/**
 * Parses `YYYY-MM-DDTHH:MM:SS[.fraction]` followed by `Z` or `±HH:MM`, with uppercase `T` and `Z`, a
 * real calendar date, and seconds 00 to 59, that falls between years 0001 and 9999 once converted to
 * UTC. Returns undefined for anything else.
 */
export function parseTime(value: string): ParsedTime | undefined {
  const match = TIME.exec(value);
  if (match === null) return undefined;
  const [, y, mo, d, h, mi, s, fraction = "", zulu, sign, oh = "0", om = "0"] =
    match;
  const year = Number(y);
  const month = Number(mo);
  const day = Number(d);
  const hour = Number(h);
  const minute = Number(mi);
  const second = Number(s);
  // There is no year zero, even one that converts to year 0001 in UTC: the stored event keeps the
  // producer's text, and PostgreSQL refuses to read year zero.
  if (year === 0 || month < 1 || month > 12 || day < 1) return undefined;
  const monthDays =
    month === 2 && isLeapYear(year) ? 29 : (DAYS_IN_MONTH[month - 1] ?? 0);
  if (day > monthDays || hour > 23 || minute > 59 || second > 59)
    return undefined;
  const offsetHours = Number(oh);
  const offsetMinutes = Number(om);
  if (zulu === undefined && (offsetHours > 23 || offsetMinutes > 59))
    return undefined;

  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  date.setUTCHours(hour, minute, second, 0);
  const offset = (sign === "-" ? -1 : 1) * (offsetHours * 60 + offsetMinutes);
  const micros = BigInt(fraction.padEnd(6, "0").slice(0, 6));
  const epochMicros =
    (BigInt(date.getTime()) -
      BigInt(zulu === undefined ? offset : 0) * 60_000n) *
      1000n +
    micros;
  // There is no year zero: PostgreSQL refuses it, and Go formats years outside 0001-9999 differently.
  if (epochMicros < FIRST_UTC_MICROS || epochMicros > LAST_UTC_MICROS)
    return undefined;
  return { epochMicros };
}

/** Formats microseconds since the epoch as `YYYY-MM-DDTHH:MM:SS.ffffffZ`. */
export function formatUtcMicros(epochMicros: bigint): string {
  const millis = epochMicros / 1000n - (epochMicros % 1000n < 0n ? 1n : 0n);
  const micros = ((epochMicros % 1_000_000n) + 1_000_000n) % 1_000_000n;
  // parseTime only returns years 0001 to 9999, so toISOString always starts with a 4-digit year.
  const iso = new Date(Number(millis)).toISOString();
  return `${iso.slice(0, 19)}.${micros.toString().padStart(6, "0")}Z`;
}

/** A JSON integer literal with no fraction or exponent, between `min` and `max`. */
export function integerLiteral(
  text: string,
  min: number,
  max: number,
): number | undefined {
  if (!/^-?(?:0|[1-9][0-9]*)$/.test(text) || text.length > 11) return undefined;
  const value = Number(text);
  return value >= min && value <= max ? value : undefined;
}

/**
 * The number rule: at most 32 characters, and an exponent, if any, between -20 and 20 (ADR-0006,
 * section 3).
 */
export function isAllowedNumber(text: string): boolean {
  if (text.length > 32) return false;
  const exponent = /[eE]([+-]?)(\d+)$/.exec(text);
  if (exponent === null) return true;
  const digits = (exponent[2] ?? "").replace(/^0+(?=\d)/, "");
  return digits.length <= 2 && Number(digits) <= 20;
}
