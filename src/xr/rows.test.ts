import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { buildTrace } from '../trace/build';
import { rollup } from '../trace/rollup';
import type { K8sEvent, K8sObject } from '../trace/types';
import { compositeRow, sortCompositeRows, traceRoute, type CompositeRow } from './rows';

interface Fixture {
  description: string;
  objects: K8sObject[];
  events: K8sEvent[];
}

const FIXTURES_DIR = new URL('../../fixtures/', import.meta.url);

/** Loads a fixture the way `src/trace/rollup.test.ts` does. */
function loadFixture(file: string): Fixture {
  return JSON.parse(readFileSync(new URL(file, FIXTURES_DIR), 'utf8')) as Fixture;
}

const FIXTURES: Record<string, Fixture> = {
  'failing-managed': loadFixture('failing-managed.json'),
  healthy: loadFixture('healthy.json'),
  'missing-ref': loadFixture('missing-ref.json'),
};

/** The row of the composite (`App/demo-app`) of one fixture. */
export function fixtureRow(file: keyof typeof FIXTURES): CompositeRow {
  const fixture = FIXTURES[file];
  const root = fixture.objects.find((object) => object.kind === 'App');
  if (!root) {
    throw new Error(`${file} has no composite resource`);
  }
  return compositeRow(rollup(buildTrace(root, fixture.objects, fixture.events)));
}

/** The rows of the three fixtures, named after the scenario they come from. */
export function fixtureRows(): CompositeRow[] {
  return (Object.keys(FIXTURES) as (keyof typeof FIXTURES)[]).map((file) => ({
    ...fixtureRow(file),
    name: `${fixtureRow(file).name} (${file})`,
  }));
}

describe('compositeRow', () => {
  it('describes a healthy composite without a failing leaf', () => {
    const row = fixtureRow('healthy');
    expect(row).toMatchObject({ kind: 'App', namespace: 'demo', name: 'demo-app', status: 'ready', ready: 'True', synced: 'True', failingLeaf: null });
    expect(row.reason).toBeUndefined();
  });

  it('names the failing leaf and its reason of a failing composite', () => {
    const row = fixtureRow('failing-managed');
    expect(row.status).toBe('failing');
    expect(row.failingLeaf).toMatchObject({ kind: 'Deployment', name: 'demo-app', status: 'failing' });
    expect(row.reason).toBe(row.failingLeaf?.reason);
    expect(row.message).toContain('Failed to pull image');
  });

  it('sorts a composite whose composed resource is missing as missing, although its own Ready condition is False, and names the leaf', () => {
    const row = fixtureRow('missing-ref');
    expect(row.status).toBe('missing');
    expect(fixtureRow('missing-ref').failingLeaf?.status).toBe('missing');
    expect(row.failingLeaf).toMatchObject({ kind: 'HTTPRoute', name: 'demo-app', status: 'missing', reason: 'NotFound' });
    expect(row.reason).toBe('NotFound');
  });
});

describe('sortCompositeRows', () => {
  it('lists failing and missing resources before ready ones, whatever the input order', () => {
    const rows = fixtureRows();
    const sorted = sortCompositeRows([rows[2], rows[0], rows[1]]).map((row) => row.name);

    expect(sorted).toEqual(['demo-app (missing-ref)', 'demo-app (failing-managed)', 'demo-app (healthy)']);
  });

  it('orders every status by statusSeverity, worst first', () => {
    const row = (status: CompositeRow['status']): CompositeRow => ({
      id: status,
      apiVersion: 'g/v1',
      kind: 'K',
      namespace: 'ns',
      name: 'n',
      status,
      failingLeaf: null,
    });
    const statuses: CompositeRow['status'][] = ['ready', 'failing', 'unknown', 'not-readable', 'missing'];
    expect(sortCompositeRows(statuses.map(row)).map((entry) => entry.status)).toEqual([
      'not-readable',
      'missing',
      'failing',
      'unknown',
      'ready',
    ]);
  });

  it('breaks ties by kind, namespace and name, in that order, without mutating the input', () => {
    const row = (kind: string, namespace: string, name: string): CompositeRow => ({
      id: `${kind}/${namespace}/${name}`,
      apiVersion: 'g/v1',
      kind,
      namespace,
      name,
      status: 'ready',
      failingLeaf: null,
    });
    const rows = [row('B', 'a', 'x'), row('A', 'z', 'y'), row('A', 'z', 'x'), row('A', 'a', 'm')];
    const before = JSON.stringify(rows);

    expect(sortCompositeRows(rows).map((entry) => entry.id)).toEqual(['A/a/m', 'A/z/x', 'A/z/y', 'B/a/x']);
    expect(JSON.stringify(rows)).toBe(before);
  });
});

describe('traceRoute', () => {
  it('is the trace route of one object, with each path segment encoded', () => {
    expect(traceRoute({ apiVersion: 'platform.example.io/v1alpha1', kind: 'App', namespace: 'demo', name: 'demo-app' })).toBe(
      '/crossplane/trace/platform.example.io/v1alpha1/App/demo/demo-app'
    );
    expect(traceRoute({ apiVersion: 'v1', kind: 'Service', namespace: 'demo', name: 'a b' })).toBe(
      '/crossplane/trace//v1/Service/demo/a%20b'
    );
  });
});
