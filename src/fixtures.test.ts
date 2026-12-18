import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const FIXTURES_DIR = join(import.meta.dirname, '../fixtures/');

/** Every fixture file under fixtures/, in a stable order. */
function fixtureFiles(): string[] {
  return readdirSync(FIXTURES_DIR)
    .filter((file) => file.endsWith('.json'))
    .sort();
}

interface Fixture {
  description: string;
  objects: { apiVersion: string; kind: string; metadata: { name: string } }[];
  events: unknown[];
}

function loadFixture(file: string): Fixture {
  return JSON.parse(readFileSync(join(FIXTURES_DIR, file), 'utf8')) as Fixture;
}

describe('fixtures', () => {
  it('ships the Crossplane v2 scenarios, including a cluster-scoped composite and the diagnosis rule object sets', () => {
    expect(fixtureFiles()).toEqual([
      'cluster-xr.json',
      'diagnose-deletion.json',
      'diagnose-pipeline.json',
      'diagnose-provider.json',
      'diagnose-readiness.json',
      'failing-managed.json',
      'healthy.json',
      'missing-ref.json',
    ]);
  });

  it.each(fixtureFiles())('%s parses and has a non-empty objects array', (file) => {
    const fixture = loadFixture(file);

    expect(fixture.description).not.toBe('');
    expect(Array.isArray(fixture.objects)).toBe(true);
    expect(fixture.objects.length).toBeGreaterThan(0);
    expect(fixture.events).toBeDefined();
    for (const object of fixture.objects) {
      expect(object.apiVersion).not.toBe('');
      expect(object.kind).not.toBe('');
      expect(object.metadata.name).not.toBe('');
    }
  });
});
