import { act, render, screen, waitFor } from '@testing-library/react';
import type { StreamUpdate } from '@kinvolk/headlamp-plugin/lib/lib/k8s/api/v1/streamingApi';
import { useEffect } from 'react';
import { describe, expect, it } from 'vitest';
import type { K8sCondition, K8sObject } from '../trace/types';
import { createObjectCache } from './cache';
import {
  COMPOSITE_DEFINITION_KIND,
  headlampAllowedNamespaces,
  headlampListAdapter,
  headlampListLib,
  sortRowsWorstFirst,
  useCompositeResources,
  type CompositeResourceRow,
  type HeadlampListLib,
  type ListAdapter,
  type ListRequest,
  type ListUpdate,
  type ListUpdateHandler,
  type UseCompositeResourcesOptions,
  type UseCompositeResourcesResult,
} from './useCompositeResources';

/**
 * The hook against a fake cluster, through the `ListAdapter` seam.
 *
 * The fake lists what it is asked for, in the namespaces it is asked for, and
 * reports what the test tells it to, as a watch would. The default adapter is
 * tested apart, against a fake of the three Headlamp functions it calls,
 * typed with `satisfies` against the SDK's own signatures.
 */

/** The injected clock: Tuesday, 15 December 2026, noon UTC. */
const NOW = Date.parse('2026-12-15T12:00:00Z');
const CLUSTER = 'sandbox';

/** A definition of one composite kind. */
function xrd(name: string, group: string, kind: string, scope: 'Namespaced' | 'Cluster' | 'LegacyCluster'): K8sObject {
  return {
    apiVersion: 'apiextensions.crossplane.io/v1',
    kind: 'CompositeResourceDefinition',
    metadata: { name, uid: `uid-xrd-${name}`, resourceVersion: '1' },
    spec: { group, scope, names: { kind, plural: `${kind.toLowerCase()}s` }, versions: [{ name: 'v1', served: true, storage: true }] },
  } satisfies K8sObject;
}

/** A composite resource with `conditions`, at `resourceVersion`. */
function composite(
  kind: string,
  name: string,
  namespace: string | undefined,
  resourceVersion: string,
  conditions: K8sCondition[],
  group = 'apps.example.io'
): K8sObject {
  return {
    apiVersion: `${group}/v1`,
    kind,
    metadata: { name, namespace, uid: `uid-${kind}-${name}`, resourceVersion, generation: 1 },
    status: { conditions },
  } satisfies K8sObject;
}

function synced(status: 'True' | 'False', reason = 'ReconcileSuccess'): K8sCondition {
  return { type: 'Synced', status, reason, lastTransitionTime: new Date(NOW - 60_000).toISOString(), observedGeneration: 1 };
}

function ready(status: 'True' | 'False', reason = 'Available'): K8sCondition {
  return { type: 'Ready', status, reason, lastTransitionTime: new Date(NOW - 60_000).toISOString(), observedGeneration: 1 };
}

/** The definitions of the fake cluster: a `Namespaced` kind, a `Cluster` kind, and one the plugin does not trace. */
const DEFINITIONS = [
  xrd('apps.example.io', 'apps.example.io', 'App', 'Namespaced'),
  xrd('clusterapps.example.io', 'apps.example.io', 'ClusterApp', 'Cluster'),
  xrd('legacyapps.legacy.example.io', 'legacy.example.io', 'LegacyApp', 'LegacyCluster'),
];

/** A composite that is Ready, one that is Failing, and one still Progressing, in two namespaces, plus a cluster-scoped one. */
const COMPOSITES: K8sObject[] = [
  composite('App', 'demo-app', 'demo', '11', [synced('True'), ready('True')]),
  composite('App', 'broken', 'demo', '21', [synced('False', 'ComposeResources'), ready('False', 'ComposingResources')]),
  composite('App', 'pending', 'other', '31', [synced('True')]),
  composite('ClusterApp', 'root', undefined, '41', [synced('True'), ready('True')]),
];

/** Whether `object` is of the kind `request` lists, in a namespace it lists. */
function coveredBy(request: ListRequest, object: K8sObject): boolean {
  const sameKind = object.apiVersion === request.kind.apiVersion && object.kind === request.kind.kind;
  return sameKind && (request.namespaces === undefined || request.namespaces.includes(object.metadata.namespace ?? ''));
}

/** The key of a kind in the fake, as in the hook. */
function kindKey(request: ListRequest): string {
  return `${request.kind.apiVersion}|${request.kind.kind}`;
}

/** A cluster behind a `ListAdapter`: it lists what it holds, and reports what the test tells it to. */
interface FakeCluster {
  /** The adapter the hook is given. */
  adapter: ListAdapter;
  /** Every request the adapter got, in order. */
  requests: ListRequest[];
  /** Every kind the adapter was asked for, in order. */
  kinds(): string[];
  /** Adds or changes an object and reports it to every subscription that covers it, as a watch would. */
  set(object: K8sObject): void;
  /** Removes an object and reports it to every subscription that covers it. */
  remove(object: K8sObject): void;
  /** Reports that the kind could not be read, to every subscription of it. */
  fail(kind: ListRequest['kind'], message: string): void;
  /** Holds the list of the kind back, so a test can see the hook wait, until `settle` is called. */
  hold(kind: ListRequest['kind']): void;
  /** Lets the list of the kind through. */
  settle(kind: ListRequest['kind']): void;
}

function fakeCluster(objects: () => K8sObject[]): FakeCluster {
  const requests: ListRequest[] = [];
  const subscriptions = new Set<{ request: ListRequest; onUpdate: ListUpdateHandler }>();
  const held = new Set<string>();

  const list = (subscription: { request: ListRequest; onUpdate: ListUpdateHandler }): void => {
    const { request, onUpdate } = subscription;
    for (const namespace of request.namespaces ?? [undefined]) {
      const scoped = { ...request, namespaces: namespace === undefined ? undefined : [namespace] };
      onUpdate({ type: 'listed', namespace, items: objects().filter((object) => coveredBy(scoped, object)) });
    }
  };

  const report = (kind: ListRequest['kind'], update: (request: ListRequest) => ListUpdate): void => {
    for (const subscription of subscriptions) {
      if (kindKey(subscription.request) === `${kind.apiVersion}|${kind.kind}`) {
        subscription.onUpdate(update(subscription.request));
      }
    }
  };

  const adapter: ListAdapter = (request, onUpdate) => {
    requests.push(request);
    const subscription = { request, onUpdate };
    subscriptions.add(subscription);
    if (!held.has(kindKey(request))) {
      list(subscription);
    }
    return () => {
      subscriptions.delete(subscription);
    };
  };

  return {
    adapter,
    requests,
    kinds: () => requests.map((request) => request.kind.kind),
    set: (object) => report({ ...COMPOSITE_DEFINITION_KIND, apiVersion: object.apiVersion, kind: object.kind }, () => ({ type: 'upserted', object })),
    remove: (object) =>
      report({ ...COMPOSITE_DEFINITION_KIND, apiVersion: object.apiVersion, kind: object.kind }, () => ({
        type: 'deleted',
        uid: object.metadata.uid ?? '',
      })),
    fail: (kind, message) => report(kind, () => ({ type: 'error', error: new Error(message), message })),
    hold: (kind) => {
      held.add(`${kind.apiVersion}|${kind.kind}`);
    },
    settle: (kind) => {
      held.delete(`${kind.apiVersion}|${kind.kind}`);
      for (const subscription of subscriptions) {
        if (kindKey(subscription.request) === `${kind.apiVersion}|${kind.kind}`) {
          list(subscription);
        }
      }
    },
  };
}

/** The `App` kind as the hook discovers it. */
const APP: ListRequest['kind'] = {
  group: 'apps.example.io',
  version: 'v1',
  apiVersion: 'apps.example.io/v1',
  kind: 'App',
  plural: 'apps',
  scope: 'Namespaced',
};

/** The `ClusterApp` kind as the hook discovers it. */
const CLUSTER_APP: ListRequest['kind'] = { ...APP, kind: 'ClusterApp', plural: 'clusterapps', scope: 'Cluster' };

/** The options of the hook over `cluster`, with the clock injected. */
function options(cluster: FakeCluster, changes: Partial<UseCompositeResourcesOptions> = {}): UseCompositeResourcesOptions {
  return { cluster: CLUSTER, listAdapter: cluster.adapter, now: () => NOW, ...changes };
}

/** Renders the hook's result as text, and hands every result to `onResult`. */
function Probe({ options, onResult }: { options: UseCompositeResourcesOptions; onResult?: (result: UseCompositeResourcesResult) => void }) {
  const result = useCompositeResources(options);
  useEffect(() => {
    onResult?.(result);
  });
  return (
    <div>
      <div>loading: {String(result.loading)}</div>
      <div>error: {result.error ?? 'none'}</div>
      <div>skipped: {result.skippedLegacyCluster.map((skipped) => skipped.name).join(', ') || 'none'}</div>
      <ul>
        {result.rows.map((row) => (
          <li key={row.id} data-testid={`row-${row.id}`}>
            {`${row.scope} ${row.kind}/${row.namespace}/${row.name}: ${row.status.status}`}
            {row.status.stale ? ' (stale)' : ''}
            {row.status.reason ? ` (${row.status.reason})` : ''}
          </li>
        ))}
      </ul>
      <button onClick={result.refresh}>refresh</button>
    </div>
  );
}

/** The latest result a probe handed to `results`. */
function latest(results: UseCompositeResourcesResult[]): UseCompositeResourcesResult {
  return results[results.length - 1];
}

describe('useCompositeResources', () => {
  it('lists every discovered kind and shows each composite with the status of its own conditions, worst first', async () => {
    const cluster = fakeCluster(() => [...DEFINITIONS, ...COMPOSITES]);
    const results: UseCompositeResourcesResult[] = [];
    render(<Probe options={options(cluster)} onResult={(result) => results.push(result)} />);

    await waitFor(() => expect(screen.getByText('loading: false')).toBeTruthy());
    expect(screen.getByText('error: none')).toBeTruthy();
    expect(screen.getByText('skipped: legacyapps.legacy.example.io')).toBeTruthy();
    const rows = latest(results).rows;
    expect(rows.map((row) => `${row.kind}/${row.namespace}/${row.name}: ${row.status.status}`)).toEqual([
      'App/demo/broken: Failing',
      'App/other/pending: Progressing',
      'App/demo/demo-app: Ready',
      'ClusterApp//root: Ready',
    ]);
    expect(rows[0].status.reason).toBe('ComposeResources');
    expect(rows[0].object).toBe(COMPOSITES[1]);
    expect(rows[1].id).toBe('apps.example.io/v1/App/other/pending');
    expect(rows[3].scope).toBe('Cluster');
  });

  it('asks for the definitions and the composite kinds, and for no Secret, Event or composed resource', async () => {
    const cluster = fakeCluster(() => [...DEFINITIONS, ...COMPOSITES]);
    render(<Probe options={options(cluster)} />);
    await waitFor(() => expect(screen.getByText('loading: false')).toBeTruthy());

    expect(cluster.kinds()).toEqual(['CompositeResourceDefinition', 'App', 'ClusterApp']);
    for (const forbidden of ['Secret', 'Event', 'Deployment', 'Service', 'ServiceAccount', 'HTTPRoute', 'ConfigMap']) {
      expect(cluster.kinds()).not.toContain(forbidden);
    }
  });

  it('re-renders the row of a composite a watch updates, and drops the row of one that is deleted', async () => {
    const objects = [...DEFINITIONS, ...COMPOSITES];
    const cluster = fakeCluster(() => objects);
    render(<Probe options={options(cluster)} />);
    await screen.findByText('Namespaced App/demo/broken: Failing (ComposeResources)');

    const fixed = composite('App', 'broken', 'demo', '22', [synced('True'), ready('True')]);
    act(() => {
      objects[objects.indexOf(COMPOSITES[1])] = fixed;
      cluster.set(fixed);
    });
    expect(await screen.findByText('Namespaced App/demo/broken: Ready')).toBeTruthy();
    expect(screen.queryByText(/broken: Failing/)).toBeNull();

    act(() => {
      cluster.remove(fixed);
    });
    await waitFor(() => expect(screen.queryByTestId('row-apps.example.io/v1/App/demo/broken')).toBeNull());
    expect(screen.getByText('Namespaced App/demo/demo-app: Ready')).toBeTruthy();
  });

  it('lists a Namespaced kind in the allowed namespaces only, and a Cluster kind across the cluster', async () => {
    const cluster = fakeCluster(() => [...DEFINITIONS, ...COMPOSITES]);
    render(<Probe options={options(cluster, { getAllowedNamespaces: () => ['demo'] })} />);
    await screen.findByText('Namespaced App/demo/demo-app: Ready');

    expect(cluster.requests.find((request) => request.kind.kind === 'App')?.namespaces).toEqual(['demo']);
    expect(cluster.requests.find((request) => request.kind.kind === 'ClusterApp')?.namespaces).toBeUndefined();
    expect(screen.getByText('Namespaced App/demo/broken: Failing (ComposeResources)')).toBeTruthy();
    expect(screen.queryByText(/App\/other\//)).toBeNull();
    expect(screen.getByText('Cluster ClusterApp//root: Ready')).toBeTruthy();
  });

  it('lists a Namespaced kind across the cluster when every namespace is allowed', async () => {
    const cluster = fakeCluster(() => [...DEFINITIONS, ...COMPOSITES]);
    render(<Probe options={options(cluster, { getAllowedNamespaces: () => [] })} />);
    await screen.findByText(/^Namespaced App\/other\/pending: Progressing/);

    expect(cluster.requests.find((request) => request.kind.kind === 'App')?.namespaces).toBeUndefined();
  });

  it('marks a composite whose conditions observed an older spec as stale', async () => {
    const stale = composite('App', 'edited', 'demo', '51', [{ ...synced('True'), observedGeneration: 1 }, ready('True')]);
    stale.metadata.generation = 2;
    const cluster = fakeCluster(() => [...DEFINITIONS, ...COMPOSITES, stale]);
    render(<Probe options={options(cluster)} />);
    expect(await screen.findByText('Namespaced App/demo/edited: Ready (stale)')).toBeTruthy();
  });

  it('is loading until the definitions and every kind have answered', async () => {
    const cluster = fakeCluster(() => [...DEFINITIONS, ...COMPOSITES]);
    cluster.hold(APP);
    const results: UseCompositeResourcesResult[] = [];
    render(<Probe options={options(cluster)} onResult={(result) => results.push(result)} />);

    await waitFor(() => expect(screen.getByText('loading: true')).toBeTruthy());
    expect(latest(results).rows.map((row) => row.name)).toEqual(['root']);

    act(() => {
      cluster.settle(APP);
    });
    await waitFor(() => expect(screen.getByText('loading: false')).toBeTruthy());
    expect(latest(results).rows).toHaveLength(4);
  });

  it('reports a kind that cannot be read, keeps the rows it had, and ends loading', async () => {
    const cluster = fakeCluster(() => [...DEFINITIONS, ...COMPOSITES]);
    render(<Probe options={options(cluster)} />);
    await screen.findByText('Namespaced App/demo/broken: Failing (ComposeResources)');

    act(() => {
      cluster.fail(APP, 'forbidden by RBAC');
    });
    expect(await screen.findByText('error: Could not list apps.example.io/v1 Apps: forbidden by RBAC')).toBeTruthy();
    expect(screen.getByText('loading: false')).toBeTruthy();
    expect(screen.getByText('Cluster ClusterApp//root: Ready')).toBeTruthy();
    expect(screen.getByTestId('row-apps.example.io/v1/App/demo/broken')).toBeTruthy();
  });

  it('reports definitions that cannot be listed, ends loading, and lists no composite', async () => {
    const cluster = fakeCluster(() => [...DEFINITIONS, ...COMPOSITES]);
    cluster.hold(COMPOSITE_DEFINITION_KIND);
    render(<Probe options={options(cluster)} />);

    await waitFor(() => expect(cluster.requests).toHaveLength(1));
    act(() => {
      cluster.fail(COMPOSITE_DEFINITION_KIND, 'the API server is unreachable');
    });
    expect(await screen.findByText('error: Could not list the composite resource definitions: the API server is unreachable')).toBeTruthy();
    expect(screen.getByText('loading: false')).toBeTruthy();
    expect(cluster.kinds()).toEqual(['CompositeResourceDefinition']);
    expect(screen.queryByRole('listitem')).toBeNull();
  });

  it('lists again on refresh, evaluating every row again', async () => {
    const cluster = fakeCluster(() => [...DEFINITIONS, ...COMPOSITES]);
    const results: UseCompositeResourcesResult[] = [];
    render(<Probe options={options(cluster)} onResult={(result) => results.push(result)} />);
    await screen.findByText('Namespaced App/demo/demo-app: Ready');
    const before = latest(results);

    act(() => {
      screen.getByText('refresh').click();
    });
    await waitFor(() => expect(screen.getByText('loading: false')).toBeTruthy());
    expect(cluster.kinds()).toEqual(['CompositeResourceDefinition', 'App', 'ClusterApp', 'CompositeResourceDefinition', 'App', 'ClusterApp']);
    expect(latest(results).rows.map((row) => row.name)).toEqual(before.rows.map((row) => row.name));
    expect(latest(results).rows[2]).not.toBe(before.rows[2]);
  });

  it('follows a definition that appears, and drops the composites of one that goes', async () => {
    const objects = [...DEFINITIONS, ...COMPOSITES];
    const cluster = fakeCluster(() => objects);
    render(<Probe options={options(cluster)} />);
    await screen.findByText('Namespaced App/demo/demo-app: Ready');

    const bucketXrd = xrd('buckets.example.io', 'buckets.example.io', 'Bucket', 'Namespaced');
    const bucket = composite('Bucket', 'photos', 'demo', '61', [synced('True')], 'buckets.example.io');
    act(() => {
      objects.push(bucketXrd, bucket);
      cluster.set(bucketXrd);
    });
    expect(await screen.findByText(/^Namespaced Bucket\/demo\/photos: Progressing/)).toBeTruthy();
    expect(cluster.kinds()).toContain('Bucket');

    act(() => {
      objects.splice(objects.indexOf(bucketXrd), 2);
      cluster.remove(bucketXrd);
    });
    await waitFor(() => expect(screen.queryByText(/Bucket/)).toBeNull());
    expect(screen.getByText('Namespaced App/demo/demo-app: Ready')).toBeTruthy();
  });

  it('keeps the row of an unchanged composite by identity, and recomputes the one that changed', async () => {
    const cache = createObjectCache<CompositeResourceRow>();
    const objects = [...DEFINITIONS, ...COMPOSITES];
    const cluster = fakeCluster(() => objects);
    const results: UseCompositeResourcesResult[] = [];
    render(<Probe options={options(cluster, { cache })} onResult={(result) => results.push(result)} />);
    await screen.findByText('Namespaced App/demo/demo-app: Ready');
    const before = latest(results).rows;

    const fixed = composite('App', 'broken', 'demo', '22', [synced('True'), ready('True')]);
    act(() => {
      objects[objects.indexOf(COMPOSITES[1])] = fixed;
      cluster.set(fixed);
    });
    await screen.findByText('Namespaced App/demo/broken: Ready');
    const after = latest(results).rows;
    expect(after.find((row) => row.name === 'demo-app')).toBe(before.find((row) => row.name === 'demo-app'));
    expect(after.find((row) => row.name === 'root')).toBe(before.find((row) => row.name === 'root'));
    expect(after.find((row) => row.name === 'broken')).not.toBe(before.find((row) => row.name === 'broken'));
    expect(cache.size).toBe(5);
  });

  it('shares rows between two readers of the same composites through the shared cache', async () => {
    const objects = [...DEFINITIONS, ...COMPOSITES];
    const cluster = fakeCluster(() => objects);
    const cache = createObjectCache<CompositeResourceRow>();
    const results: UseCompositeResourcesResult[][] = [[], []];
    render(
      <>
        <Probe options={options(cluster, { cache })} onResult={(result) => results[0].push(result)} />
        <Probe options={options(cluster, { cache })} onResult={(result) => results[1].push(result)} />
      </>
    );
    await screen.findAllByText('Namespaced App/demo/demo-app: Ready');

    const first = latest(results[0]).rows;
    const second = latest(results[1]).rows;
    expect(second.find((row) => row.name === 'demo-app')).toBe(first.find((row) => row.name === 'demo-app'));
    expect(second.find((row) => row.name === 'broken')).toBe(first.find((row) => row.name === 'broken'));
  });

  it('stops listing and watching when unmounted', async () => {
    const cluster = fakeCluster(() => [...DEFINITIONS, ...COMPOSITES]);
    const view = render(<Probe options={options(cluster)} />);
    await screen.findByText('Namespaced App/demo/demo-app: Ready');

    view.unmount();
    act(() => {
      cluster.set(composite('App', 'late', 'demo', '71', [synced('True'), ready('True')]));
    });
    expect(screen.queryByRole('listitem')).toBeNull();
  });
});

describe('sortRowsWorstFirst', () => {
  /** A row with the identity and status the sort reads. */
  function row(kind: string, namespace: string, name: string, status: CompositeResourceRow['status']['status']): CompositeResourceRow {
    return {
      id: `apps.example.io/v1/${kind}/${namespace}/${name}`,
      apiVersion: 'apps.example.io/v1',
      kind,
      namespace,
      name,
      scope: namespace === '' ? 'Cluster' : 'Namespaced',
      status: { status, stale: false },
      object: composite(kind, name, namespace || undefined, '1', []),
    };
  }

  it('orders by statusRank, then by kind, namespace and name in code point order, without mutating the input', () => {
    const rows = [
      row('App', 'demo', 'b-ready', 'Ready'),
      row('ClusterApp', '', 'z', 'Progressing'),
      row('App', 'team', 'a-stuck', 'Stuck'),
      row('App', 'demo', 'a-ready', 'Ready'),
      row('App', 'demo', 'forbidden', 'Forbidden'),
      row('App', 'demo', 'paused', 'Paused'),
      row('ClusterApp', '', 'a', 'Progressing'),
      row('App', 'demo', 'unknown', 'Unknown'),
    ];
    const sorted = sortRowsWorstFirst(rows);
    expect(sorted.map((entry) => entry.name)).toEqual([
      'forbidden',
      'a-stuck',
      'a',
      'z',
      'unknown',
      'paused',
      'a-ready',
      'b-ready',
    ]);
    expect(rows.map((entry) => entry.name)).toEqual(['b-ready', 'z', 'a-stuck', 'a-ready', 'forbidden', 'paused', 'a', 'unknown']);
  });
});

/** A fake of the three Headlamp functions the default adapter calls, recording what it was asked. */
interface FakeHeadlamp {
  lib: HeadlampListLib;
  /** Every `request` path, in order. */
  paths: string[];
  /** Every watch opened: its URL and the callback to send events to. */
  watches: { url: string; send: (update: StreamUpdate<K8sObject>) => void; cancelled: boolean }[];
  /** Answers one request path. */
  answer(path: string): unknown;
  allowed: string[];
}

/** The list body the API server returns for a path. */
function listBody(resourceVersion: string, ...items: unknown[]): unknown {
  return { apiVersion: 'apps.example.io/v1', kind: 'AppList', metadata: { resourceVersion }, items };
}

function fakeHeadlamp(answer: (path: string) => unknown): FakeHeadlamp {
  const fake: FakeHeadlamp = {
    lib: {
      async request(path: string) {
        fake.paths.push(path);
        return answer(path);
      },
      stream<T>(url: string, cb: (update: T) => void) {
        // The adapter instantiates `T` as the watch event, and the test sends those.
        const watch = { url, send: (update: StreamUpdate<K8sObject>) => cb(update as T), cancelled: false };
        fake.watches.push(watch);
        return {
          cancel: () => {
            watch.cancelled = true;
          },
          getSocket: () => null,
        };
      },
      getAllowedNamespaces(cluster?: string | null) {
        return fake.allowed.filter((allowed) => allowed.startsWith(`${cluster ?? ''}:`)).map((allowed) => allowed.split(':')[1]);
      },
    } satisfies HeadlampListLib,
    paths: [],
    watches: [],
    answer,
    allowed: [],
  };
  return fake;
}

/** Installs `fake` as `globalThis.pluginLib` for one test, and takes it down after. */
function installPluginLib(fake: FakeHeadlamp): () => void {
  const previous = Reflect.get(globalThis, 'pluginLib');
  Reflect.set(globalThis, 'pluginLib', {
    ApiProxy: { request: fake.lib.request, stream: fake.lib.stream },
    K8s: { cluster: { getAllowedNamespaces: fake.lib.getAllowedNamespaces } },
  });
  return () => {
    Reflect.set(globalThis, 'pluginLib', previous);
  };
}

/** Every update an adapter reported. */
function record(): { updates: ListUpdate[]; onUpdate: ListUpdateHandler } {
  const updates: ListUpdate[] = [];
  return { updates, onUpdate: (update) => updates.push(update) };
}

describe('headlampListAdapter', () => {
  it('lists a kind in each namespace it is given and watches each list from its resourceVersion', async () => {
    const fake = fakeHeadlamp((path) => listBody(path.includes('demo') ? '7' : '8', composite('App', `in-${path.includes('demo') ? 'demo' : 'other'}`, 'demo', '1', [])));
    const uninstall = installPluginLib(fake);
    const { updates, onUpdate } = record();
    try {
      const cancel = headlampListAdapter({ kind: APP, cluster: CLUSTER, namespaces: ['demo', 'other'] }, onUpdate);
      await waitFor(() => expect(fake.watches).toHaveLength(2));

      expect(fake.paths).toEqual([
        '/apis/apps.example.io/v1/namespaces/demo/apps',
        '/apis/apps.example.io/v1/namespaces/other/apps',
      ]);
      expect(fake.watches.map((watch) => watch.url)).toEqual([
        '/apis/apps.example.io/v1/namespaces/demo/apps?watch=1&resourceVersion=7',
        '/apis/apps.example.io/v1/namespaces/other/apps?watch=1&resourceVersion=8',
      ]);
      expect(updates.map((update) => update.type)).toEqual(['listed', 'listed']);
      expect(updates[0]).toMatchObject({ namespace: 'demo', items: [{ apiVersion: 'apps.example.io/v1', kind: 'App' }] });

      cancel();
      expect(fake.watches.every((watch) => watch.cancelled)).toBe(true);
    } finally {
      uninstall();
    }
  });

  it('lists a Cluster kind, or a kind with no namespaces, once across the cluster', async () => {
    const fake = fakeHeadlamp(() => listBody('9'));
    const uninstall = installPluginLib(fake);
    try {
      const { onUpdate } = record();
      headlampListAdapter({ kind: CLUSTER_APP, cluster: CLUSTER, namespaces: ['demo'] }, onUpdate);
      headlampListAdapter({ kind: APP, cluster: CLUSTER, namespaces: undefined }, onUpdate);
      await waitFor(() => expect(fake.watches).toHaveLength(2));

      expect(fake.paths).toEqual(['/apis/apps.example.io/v1/clusterapps', '/apis/apps.example.io/v1/apps']);
    } finally {
      uninstall();
    }
  });

  it('reports a watch event as the new version of the object, its deletion, and lists again after an ERROR', async () => {
    const fake = fakeHeadlamp(() => listBody('7', composite('App', 'demo-app', 'demo', '7', [])));
    const uninstall = installPluginLib(fake);
    const { updates, onUpdate } = record();
    try {
      headlampListAdapter({ kind: APP, cluster: CLUSTER, namespaces: undefined }, onUpdate);
      await waitFor(() => expect(fake.watches).toHaveLength(1));

      const modified = composite('App', 'demo-app', 'demo', '8', [ready('True')]);
      const added = composite('App', 'new', 'demo', '3', []);
      fake.watches[0].send({ type: 'MODIFIED', object: modified });
      fake.watches[0].send({ type: 'ADDED', object: added });
      fake.watches[0].send({ type: 'DELETED', object: added });
      expect(updates.slice(1)).toEqual([
        { type: 'upserted', object: modified },
        { type: 'upserted', object: added },
        { type: 'deleted', uid: 'uid-App-new' },
      ]);

      fake.watches[0].send({ type: 'ERROR', object: composite('App', 'status', 'demo', '0', []) });
      await waitFor(() => expect(fake.paths).toHaveLength(2));
      expect(fake.watches[0].cancelled).toBe(true);
      expect(fake.watches).toHaveLength(2);
      expect(updates[4]).toMatchObject({ type: 'listed', namespace: undefined });
    } finally {
      uninstall();
    }
  });

  it('reports a failed list, and nothing once cancelled, even when the list answers late', async () => {
    let reject: (error: Error) => void = () => {};
    const fake = fakeHeadlamp((path) => {
      if (path.includes('namespaces/other')) {
        return new Promise((_, fail) => {
          reject = fail;
        });
      }
      return listBody('1');
    });
    const uninstall = installPluginLib(fake);
    const { updates, onUpdate } = record();
    try {
      const cancel = headlampListAdapter({ kind: APP, cluster: CLUSTER, namespaces: ['demo', 'other'] }, onUpdate);
      await waitFor(() => expect(fake.watches).toHaveLength(1));
      cancel();
      await act(async () => {
        reject(new Error('forbidden'));
      });

      expect(fake.watches[0].cancelled).toBe(true);
      expect(updates).toHaveLength(1);
    } finally {
      uninstall();
    }
  });

  it('ends in an error update outside Headlamp, where there is no plugin library', () => {
    expect(headlampListLib()).toBeNull();
    const { updates, onUpdate } = record();
    const cancel = headlampListAdapter({ kind: APP, cluster: CLUSTER, namespaces: undefined }, onUpdate);

    expect(updates).toEqual([{ type: 'error', error: undefined, message: 'Headlamp is not running: there is no plugin library to list from.' }]);
    expect(() => cancel()).not.toThrow();
    expect(headlampAllowedNamespaces(CLUSTER)).toEqual([]);
  });

  it('reads the plugin library, and the allowed namespaces through it', () => {
    const fake = fakeHeadlamp(() => listBody('1'));
    fake.allowed = [`${CLUSTER}:demo`, `${CLUSTER}:team`, 'other:elsewhere'];
    const uninstall = installPluginLib(fake);
    try {
      expect(headlampListLib()?.getAllowedNamespaces(CLUSTER)).toEqual(['demo', 'team']);
      expect(headlampAllowedNamespaces(CLUSTER)).toEqual(['demo', 'team']);
    } finally {
      uninstall();
    }
  });

  it('ignores a plugin library that lacks one of the functions', () => {
    const previous = Reflect.get(globalThis, 'pluginLib');
    Reflect.set(globalThis, 'pluginLib', { ApiProxy: { request: async () => ({}) }, K8s: {} });
    try {
      expect(headlampListLib()).toBeNull();
    } finally {
      Reflect.set(globalThis, 'pluginLib', previous);
    }
  });
});
