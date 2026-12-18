import { describe, expect, it } from 'vitest';
import { MAX_MESSAGE_LENGTH, normaliseMessage } from './normalise';

describe('normaliseMessage', () => {
  it.each<[string, string, string]>([
    ['leaves a message with nothing to normalise alone', 'ReconcileError: update failed', 'ReconcileError: update failed'],
    ['leaves an empty message empty', '', ''],

    // Quoted names.
    ['replaces a double-quoted name', 'Failed to pull image "ghcr.io/example/demo-app:v9.9.9": not found', 'Failed to pull image <name>: not found'],
    ['replaces a single-quoted name', "apply failed: 'bucket-us-east-1' already exists", 'apply failed: <name> already exists'],
    ['replaces every quoted name, and keeps what surrounds the quotes', `namespace "demo" and cluster 'prod-1' disagree`, 'namespace <name> and cluster <name> disagree'],
    ['replaces a quoted name that spans lines', 'cannot create "the\n  bucket" in AWS', 'cannot create <name> in AWS'],

    // UUIDs.
    ['replaces a lower-case UUID', 'object 5f0e1c8e-7f9a-4b3c-9d2e-1a2b3c4d5e6f is being deleted', 'object <uuid> is being deleted'],
    ['replaces an upper-case UUID', 'owner 5F0E1C8E-7F9A-4B3C-9D2E-1A2B3C4D5E6F not found', 'owner <uuid> not found'],
    ['leaves a shorter group of hex digits alone', 'revision 5f0e1c8e-7f9a-4b3c is not a UUID', 'revision 5f0e1c8e-7f9a-4b3c is not a UUID'],

    // IPv4 addresses.
    ['replaces an IPv4 address with a port', 'dial tcp 10.0.0.1:8080: connection refused', 'dial tcp <ip>: connection refused'],
    ['replaces an IPv4 address without a port', 'connect 192.168.1.10 timed out', 'connect <ip> timed out'],
    ['replaces two addresses in one message', 'health check moved from 10.0.0.1 to 10.0.0.2:53', 'health check moved from <ip> to <ip>'],

    // Timestamps.
    ['replaces an RFC 3339 timestamp', 'failed since 2026-12-15T12:00:00Z', 'failed since <timestamp>'],
    ['replaces a timestamp with fractions and an offset', 'observed at 2026-12-15T12:00:00.123+01:00', 'observed at <timestamp>'],
    ['replaces a timestamp with a space before the time', 'last seen 2026-12-15 12:00:00 UTC', 'last seen <timestamp> UTC'],
    ['replaces a date on its own', 'created on 2026-12-15', 'created on <timestamp>'],

    // Numbers.
    ['replaces a standalone integer', '3 retries after 30 attempts', '<n> retries after <n> attempts'],
    ['replaces a decimal', 'wanted 2.5 replicas', 'wanted <n> replicas'],
    ['replaces a number next to punctuation', 'ready: 2/4, failed (1)', 'ready: <n>/<n>, failed (<n>)'],
    ['replaces a number before a full stop', 'gave up after 5.', 'gave up after <n>.'],
    ['leaves a version tag alone', 'image app:v9.9.9 is broken', 'image app:v9.9.9 is broken'],
    ['leaves a number inside a name alone', 'pod demo-app-5c9f8d7b9-x2k4p is pending', 'pod demo-app-5c9f8d7b9-x2k4p is pending'],
    ['leaves a number with a unit alone', 'progressing for 10m', 'progressing for 10m'],

    // Whitespace.
    ['collapses runs of spaces', 'failed   to   reconcile', 'failed to reconcile'],
    ['collapses tabs and newlines', 'failed to\n\treconcile\r\nthe bucket', 'failed to reconcile the bucket'],
    ['trims both ends', '  reconcile failed  ', 'reconcile failed'],

    // Everything at once, in a fixed order.
    [
      'replaces every placeholder in one message',
      `  At 2026-12-15T12:00:00Z node 10.0.0.1 could not mount secret "5f0e1c8e-7f9a-4b3c-9d2e-1a2b3c4d5e6f" after 3 tries.\n`,
      'At <timestamp> node <ip> could not mount secret <name> after <n> tries.',
    ],
  ])('%s', (_description, message, expected) => {
    expect(normaliseMessage(message)).toBe(expected);
  });

  describe('the 120-character cap', () => {
    const long = 'x'.repeat(300);

    it('cuts a message longer than 120 characters to 120', () => {
      const normalised = normaliseMessage(long);

      expect(normalised).toHaveLength(MAX_MESSAGE_LENGTH);
      expect(normalised).toBe('x'.repeat(120));
    });

    it('keeps a message of exactly 120 characters', () => {
      expect(normaliseMessage('y'.repeat(120))).toBe('y'.repeat(120));
    });

    it('cuts after normalising, so placeholders count for what they are', () => {
      // 130 digits collapse to a 3-character placeholder, well under the cap.
      expect(normaliseMessage('9'.repeat(130))).toBe('<n>');
    });

    it('does not split a character in two', () => {
      // 130 emoji, each two UTF-16 code units: the cut keeps 120 whole characters.
      const normalised = normaliseMessage('🔥'.repeat(130));

      expect(Array.from(normalised)).toHaveLength(MAX_MESSAGE_LENGTH);
      expect(normalised).toBe('🔥'.repeat(120));
    });

    it('does not end on the space a cut leaves behind', () => {
      const normalised = normaliseMessage(`${'a'.repeat(119)} ${'b'.repeat(20)}`);

      expect(normalised).toBe('a'.repeat(119));
    });
  });

  it.each([
    'Failed to pull image "ghcr.io/example/demo-app:v9.9.9": not found',
    'dial tcp 10.0.0.1:8080: connection refused',
    'observed at 2026-12-15T12:00:00.123+01:00 by 3 replicas',
    '5f0e1c8e-7f9a-4b3c-9d2e-1a2b3c4d5e6f 2.5   times\n',
  ])('is idempotent for %j', (message) => {
    const once = normaliseMessage(message);

    expect(normaliseMessage(once)).toBe(once);
  });
});
