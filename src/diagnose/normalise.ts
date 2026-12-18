/**
 * Normalises an error message for grouping. The Top causes panel will group
 * the failing composite resources by `normaliseMessage` of their message, so
 * that `Failed to pull image "app:v1"` and `Failed to pull image "other:v2"`
 * count as one cause.
 *
 * Pure: a string goes in, a new string comes out.
 */

/** The longest normal form; a longer one is cut to this many characters. */
export const MAX_MESSAGE_LENGTH = 120;

/** An ISO-8601 / RFC 3339 date, with an optional time and zone: `2026-12-15`, `2026-12-15T12:00:00Z`, `2026-12-15T12:00:00.123+01:00`. */
const TIMESTAMP = /(?<![\d.-])\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?(?![\d-])/g;

/** A UUID: five groups of 8, 4, 4, 4 and 12 hex digits. */
const UUID = /\b[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\b/g;

/** An IPv4 address, with an optional `:port`. */
const IPV4 = /\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}(?::\d+)?(?![\d.])/g;

/** A quoted name, in double or single quotes. */
const QUOTED = /"[^"]*"|'[^']*'/g;

/** A standalone number: an integer or a decimal, not glued to a word character on either side, so versions, names and units keep their digits. */
const NUMBER = /(?<![\w.])\d+(?:\.\d+)*(?!\w)/g;

/**
 * The normal form of `message` for grouping.
 *
 * In this order, so that the digits of a timestamp, an address or a UUID are
 * not taken for plain numbers: timestamps become `<timestamp>`, UUIDs
 * `<uuid>`, IPv4 addresses `<ip>`, quoted names `<name>` and standalone
 * numbers `<n>`. Then consecutive whitespace is collapsed to one space, the
 * ends are trimmed, and the result is cut to `MAX_MESSAGE_LENGTH` characters.
 */
export function normaliseMessage(message: string): string {
  const normalised = message
    .replace(TIMESTAMP, '<timestamp>')
    .replace(UUID, '<uuid>')
    .replace(IPV4, '<ip>')
    .replace(QUOTED, '<name>')
    .replace(NUMBER, '<n>')
    .replace(/\s+/g, ' ')
    .trim();
  // By code points, so that the cut never splits a character in two.
  const characters = Array.from(normalised);
  return characters.length <= MAX_MESSAGE_LENGTH ? normalised : characters.slice(0, MAX_MESSAGE_LENGTH).join('').trimEnd();
}
