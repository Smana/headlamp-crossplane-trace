import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildTrace } from '../trace/build';
import { rollup } from '../trace/rollup';
import type { K8sEvent, K8sObject } from '../trace/types';
import {
  NO_COMPOSITE_ROW_FILTER,
  compositeRow,
  distinctSorted,
  filterCompositeRows,
  isCompositeRowFilterActive,
  sortCompositeRows,
  toggleCompositeRowStatus,
  traceRoute,
  type CompositeResourceRow,
  type CompositeRowFilter,
} from './rows';

interface Fixture {
  description: string;
  objects: K8sObject[];
  events: K8sEvent[];
}

const FIXTURES_DIR = join(import.meta.dirname, '../../fixtures/');

/** Loads a fixture the way `src/trace/rollup.test.ts` does. */
function loadFixture(file: string): Fixture {
  return JSON.parse(readFileSync(join(FIXTURES_DIR, file), 'utf8')) as Fixture;
}

const FIXTURES: Record<string, Fixture> = {
  'failing-managed': loadFixture('failing-managed.json'),
  healthy: loadFixture('healthy.json'),
  'missing-ref': loadFixture('missing-ref.json'),
};

/** The row of the composite (`App/demo-app`) of one fixture. */
export function fixtureRow(file: keyof typeof FIXTURES): CompositeResourceRow {
  const fixture = FIXTURES[file];
  const root = fixture.objects.find((object) => object.kind === 'App');
  if (!root) {
    throw new Error(`${file} has no composite resource`);
  }
  return compositeRow(rollup(buildTrace(root, fixture.objects, fixture.events)));
}

/** The rows of the three fixtures, named after the scenario they come from. */
export function fixtureRows(): CompositeResourceRow[] {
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
    const row = (status: CompositeResourceRow['status']): CompositeResourceRow => ({
      id: status,
      apiVersion: 'g/v1',
      kind: 'K',
      namespace: 'ns',
      name: 'n',
      status,
      failingLeaf: null,
    });
    const statuses: CompositeResourceRow['status'][] = ['ready', 'failing', 'unknown', 'not-readable', 'missing'];
    expect(sortCompositeRows(statuses.map(row)).map((entry) => entry.status)).toEqual([
      'not-readable',
      'missing',
      'failing',
      'unknown',
      'ready',
    ]);
  });

  it('breaks ties by kind, namespace and name, in that order, without mutating the input', () => {
    const row = (kind: string, namespace: string, name: string): CompositeResourceRow => ({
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

/** A row with only what the filters read; `status` is `ready` unless given. */
function rowOf(kind: string, namespace: string, name: string, status: CompositeResourceRow['status'] = 'ready', reason?: string): CompositeResourceRow {
  return {
    id: `${kind}/${namespace}/${name}`,
    apiVersion: 'example.org/v1',
    kind,
    namespace,
    name,
    status,
    failingLeaf: null,
    ...(reason === undefined ? {} : { reason }),
  };
}

/** Rows across kinds, namespaces and every status a filter selects. */
function filterRows(): CompositeResourceRow[] {
  return [
    rowOf('App', 'demo', 'demo-app'),
    rowOf('App', 'team-a', 'web', 'failing', 'ImagePullBackOff'),
    rowOf('Bucket', 'team-a', 'assets', 'missing', 'NotFound'),
    rowOf('Bucket', 'team-b', 'logs', 'not-readable', 'Forbidden'),
    rowOf('PostgreSQL', 'team-b', 'db'),
  ];
}

describe('filterCompositeRows', () => {
  const all = (filter: Partial<CompositeRowFilter>): string[] => filterCompositeRows(filterRows(), { ...NO_COMPOSITE_ROW_FILTER, ...filter }).map((row) => row.id);

  it('shows every row, in the given order, for the empty filter', () => {
    expect(all({})).toEqual(['App/demo/demo-app', 'App/team-a/web', 'Bucket/team-a/assets', 'Bucket/team-b/logs', 'PostgreSQL/team-b/db']);
    expect(all({ query: '   ' })).toHaveLength(5);
  });

  it('matches the query case-insensitively against the name, namespace, kind and reason', () => {
    expect(all({ query: 'WEB' })).toEqual(['App/team-a/web']);
    expect(all({ query: 'TEAM-B' })).toEqual(['Bucket/team-b/logs', 'PostgreSQL/team-b/db']);
    expect(all({ query: 'bucket' })).toEqual(['Bucket/team-a/assets', 'Bucket/team-b/logs']);
    expect(all({ query: 'notfound' })).toEqual(['Bucket/team-a/assets']);
  });

  it('trims the query and matches it as a substring of any of the four fields', () => {
    expect(all({ query: '  team-a  ' })).toEqual(['App/team-a/web', 'Bucket/team-a/assets']);
    expect(all({ query: 'eam' })).toEqual(['App/team-a/web', 'Bucket/team-a/assets', 'Bucket/team-b/logs', 'PostgreSQL/team-b/db']);
    expect(all({ query: 'demo-app' })).toEqual(['App/demo/demo-app']);
  });

  it('shows no row when none of the four fields contains the query', () => {
    expect(all({ query: 'ready' })).toEqual([]);
    expect(all({ query: 'example.org' })).toEqual([]);
  });

  it('matches the exact kind or namespace, and all of them when empty', () => {
    expect(all({ kind: 'App' })).toEqual(['App/demo/demo-app', 'App/team-a/web']);
    expect(all({ namespace: 'team-a' })).toEqual(['App/team-a/web', 'Bucket/team-a/assets']);
    expect(all({ kind: '', namespace: '' })).toHaveLength(5);
    expect(all({ kind: 'app' })).toEqual([]);
    expect(all({ namespace: 'team' })).toEqual([]);
  });

  it("selects one status, `missing` covering the rows that are not readable as well", () => {
    expect(all({ status: 'failing' })).toEqual(['App/team-a/web']);
    expect(all({ status: 'missing' })).toEqual(['Bucket/team-a/assets', 'Bucket/team-b/logs']);
    expect(all({ status: 'ready' })).toEqual(['App/demo/demo-app', 'PostgreSQL/team-b/db']);
    expect(all({ status: 'all' })).toHaveLength(5);
  });

  it('combines the query, the kind, the namespace and the status, each narrowing the others', () => {
    expect(all({ kind: 'Bucket', status: 'missing' })).toEqual(['Bucket/team-a/assets', 'Bucket/team-b/logs']);
    expect(all({ kind: 'Bucket', namespace: 'team-a', status: 'missing' })).toEqual(['Bucket/team-a/assets']);
    expect(all({ namespace: 'team-b', status: 'missing', query: 'forbid' })).toEqual(['Bucket/team-b/logs']);
    expect(all({ kind: 'App', namespace: 'team-b' })).toEqual([]);
    expect(all({ query: 'team-a', status: 'ready' })).toEqual([]);
  });

  it('keeps the rows it shows as they were and does not mutate the input or the filter', () => {
    const rows = filterRows();
    const filter: CompositeRowFilter = { query: ' a ', kind: 'Bucket', namespace: 'team-a', status: 'all' };
    const before = JSON.stringify({ rows, filter });

    const shown = filterCompositeRows(rows, filter);

    expect(shown).toHaveLength(1);
    expect(shown[0]).toBe(rows[2]);
    expect(JSON.stringify({ rows, filter })).toBe(before);
    expect(filterCompositeRows([], filter)).toEqual([]);
  });
});

describe('toggleCompositeRowStatus', () => {
  it('selects the status of the chip that was clicked', () => {
    expect(toggleCompositeRowStatus(NO_COMPOSITE_ROW_FILTER, 'failing')).toEqual({ ...NO_COMPOSITE_ROW_FILTER, status: 'failing' });
    expect(toggleCompositeRowStatus({ ...NO_COMPOSITE_ROW_FILTER, status: 'ready' }, 'missing')).toMatchObject({ status: 'missing' });
  });

  it("clears the status to `all` when the chip clicked is the active one", () => {
    expect(toggleCompositeRowStatus({ ...NO_COMPOSITE_ROW_FILTER, status: 'failing' }, 'failing')).toEqual(NO_COMPOSITE_ROW_FILTER);
  });

  it('keeps the query, the kind and the namespace, and does not mutate the filter', () => {
    const filter: CompositeRowFilter = { query: 'web', kind: 'App', namespace: 'team-a', status: 'ready' };
    const toggled = toggleCompositeRowStatus(filter, 'failing');

    expect(toggled).toEqual({ query: 'web', kind: 'App', namespace: 'team-a', status: 'failing' });
    expect(filter.status).toBe('ready');
  });
});

describe('isCompositeRowFilterActive', () => {
  it('is false only for the filter that shows every row', () => {
    expect(isCompositeRowFilterActive(NO_COMPOSITE_ROW_FILTER)).toBe(false);
    expect(isCompositeRowFilterActive({ ...NO_COMPOSITE_ROW_FILTER, query: '  ' })).toBe(false);
  });

  it('is true when the query, the kind, the namespace or the status selects a subset', () => {
    expect(isCompositeRowFilterActive({ ...NO_COMPOSITE_ROW_FILTER, query: 'web' })).toBe(true);
    expect(isCompositeRowFilterActive({ ...NO_COMPOSITE_ROW_FILTER, kind: 'App' })).toBe(true);
    expect(isCompositeRowFilterActive({ ...NO_COMPOSITE_ROW_FILTER, namespace: 'team-a' })).toBe(true);
    expect(isCompositeRowFilterActive({ ...NO_COMPOSITE_ROW_FILTER, status: 'ready' })).toBe(true);
  });
});

describe('distinctSorted', () => {
  it('lists each distinct value once, in code point order', () => {
    expect(distinctSorted(['team-b', 'App', 'team-a', 'App', 'Bucket', 'team-a'])).toEqual(['App', 'Bucket', 'team-a', 'team-b']);
  });

  it('orders by code points, so capitals sort before lower case whatever the locale', () => {
    expect(distinctSorted(['b', 'A', 'a', 'B'])).toEqual(['A', 'B', 'a', 'b']);
  });

  it('leaves out the empty value, which stands for every kind or namespace in a filter', () => {
    expect(distinctSorted(['', 'App', '', 'Bucket'])).toEqual(['App', 'Bucket']);
    expect(distinctSorted([])).toEqual([]);
    expect(distinctSorted(['', ''])).toEqual([]);
  });

  it('does not mutate the input', () => {
    const values = ['b', 'a', 'b'];
    distinctSorted(values);
    expect(values).toEqual(['b', 'a', 'b']);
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
