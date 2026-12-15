import { act, renderHook, waitFor } from '@testing-library/react';
import type { StreamResultsCb } from '@kinvolk/headlamp-plugin/lib/ApiProxy';
import { describe, expect, it } from 'vitest';
import { nodeId } from '../trace/build';
import { status } from '../trace/status';
import type { K8sEvent, K8sObject, ResourceRef, TraceNode } from '../trace/types';
import { rollup, type TraceRollup } from '../trace/rollup';
import {
  COMPOSITE_LABEL,
  MAX_CONCURRENT_REQUESTS,
  SECRET_METADATA_ACCEPT,
  fetchTrace,
  headlampTraceFetcher,
  secretMetadata,
  useTrace,
  withFetchErrors,
  type HeadlampApiProxy,
  type ReadOptions,
  type TraceFetcher,
  type TraceKind,
  type TraceRef,
  type TraceTarget,
  type UseTraceResult,
} from './useTrace';

/**
 * The tests inject a fake `TraceFetcher` that answers from a fixed object set
 * and records every request, so they prove what the hook asks of the cluster
 * and nothing about a real one. The Headlamp adapter is tested apart, over a
 * fake `ApiProxy` typed against the SDK.
 */

/** The clock the statuses are evaluated at. */
const NOW = 1_767_000_000_000;

const NAMESPACED_TARGET: TraceTarget = { apiVersion: 'demo.example.org/v1', kind: 'App', name: 'demo-app', namespace: 'demo' };
const CLUSTER_TARGET: TraceTarget = { apiVersion: 'demo.example.org/v1', kind: 'ClusterApp', name: 'demo-cluster' };

/** A composite with `refs`, in `namespace` or cluster-scoped when it is `''`. */
function composite(apiVersion: string, kind: string, name: string, namespace: string, refs: ResourceRef[], uid?: string): K8sObject {
  return {
    apiVersion,
    kind,
    metadata: { name, ...(namespace === '' ? {} : { namespace }), ...(uid === undefined ? {} : { uid, resourceVersion: '42' }) },
    spec: { crossplane: { resourceRefs: refs } },
    status: { conditions: [{ type: 'Ready', status: 'True' }] },
  };
}

/** An object without references, in `namespace` or cluster-scoped when it is `''`. */
function object(apiVersion: string, kind: string, name: string, namespace: string, uid?: string): K8sObject {
  return {
    apiVersion,
    kind,
    metadata: { name, ...(namespace === '' ? {} : { namespace }), ...(uid === undefined ? {} : { uid }) },
  };
}

/** The rejection of a request the API answered with `status`. */
function httpError(status: number, message: string): Error {
  return Object.assign(new Error(message), { status });
}

/** What the fake cluster answers: objects by node id, the owned lists and the events. */
interface FakeCluster {
  /** By node id: the object the API returns, or the HTTP status it answers with. */
  objects: Record<string, K8sObject | number>;
  /** What every `listOwned` of a matching kind and namespace returns. */
  owned?: K8sObject[];
  /** What every `listEvents` returns, filtered by `involvedObject.uid`. */
  events?: K8sEvent[];
  /** How long every request takes, so that requests pile up behind the limit. */
  delayMs?: number;
}

/** A fake cluster with what it was asked. */
interface FakeFetcher {
  fetcher: TraceFetcher;
  gets: Array<{ ref: TraceRef; options: ReadOptions }>;
  ownedLists: Array<{ kind: TraceKind; namespace: string; rootName: string; options: ReadOptions }>;
  eventLists: Array<{ namespace: string; uid: string }>;
  watches: Array<{ target: TraceTarget; report: (resourceVersion: string | undefined) => void; cancelled: boolean }>;
  /** The most requests that were in flight at once, over every method. */
  peak: () => number;
}

/** A `TraceFetcher` that answers from `cluster` and records every request. */
function fakeFetcher(cluster: FakeCluster): FakeFetcher {
  const gets: FakeFetcher['gets'] = [];
  const ownedLists: FakeFetcher['ownedLists'] = [];
  const eventLists: FakeFetcher['eventLists'] = [];
  const watches: FakeFetcher['watches'] = [];
  let inFlight = 0;
  let peak = 0;

  /** Every request passes here, so that the peak covers all of them. */
  async function gate<T>(request: () => T): Promise<T> {
    inFlight++;
    peak = Math.max(peak, inFlight);
    try {
      if (cluster.delayMs) {
        await new Promise((resolve) => setTimeout(resolve, cluster.delayMs));
      }
      return request();
    } finally {
      inFlight--;
    }
  }

  const fetcher = {
    get: (ref, options) =>
      gate(() => {
        gets.push({ ref: { ...ref }, options });
        const answer = cluster.objects[nodeId(ref.apiVersion, ref.kind, ref.namespace, ref.name)];
        if (answer === undefined) {
          throw httpError(404, `${ref.kind} ${ref.name} not found`);
        }
        if (typeof answer === 'number') {
          throw httpError(answer, `the API answered ${answer} for ${ref.kind} ${ref.name}`);
        }
        return structuredClone(answer);
      }),
    listOwned: (kind, namespace, rootName, options) =>
      gate(() => {
        ownedLists.push({ kind: { ...kind }, namespace, rootName, options });
        return (cluster.owned ?? [])
          .filter((item) => item.apiVersion === kind.apiVersion && item.kind === kind.kind && (item.metadata.namespace ?? '') === namespace)
          .map((item) => structuredClone(item));
      }),
    listEvents: (namespace, uid) =>
      gate(() => {
        eventLists.push({ namespace, uid });
        return (cluster.events ?? []).filter((event) => event.involvedObject.uid === uid).map((event) => structuredClone(event));
      }),
    watch: (target, onResourceVersion) => {
      const watch = { target: { ...target }, report: onResourceVersion, cancelled: false };
      watches.push(watch);
      return () => {
        watch.cancelled = true;
      };
    },
  } satisfies TraceFetcher;

  return { fetcher, gets, ownedLists, eventLists, watches, peak: () => peak };
}

/** The tree and rollup of a `useTrace` result, once loaded; fails the test otherwise. */
function loaded(result: { current: UseTraceResult }): { tree: TraceNode; trace: TraceRollup } {
  const current = result.current;
  if (current.status !== 'loaded') {
    throw new Error(`expected the trace to be loaded, not ${current.status}`);
  }
  return current;
}

/** The node with `id` in a tree, or undefined. */
function nodeOf<N extends { id: string; children: N[] }>(tree: N, id: string): N | undefined {
  if (tree.id === id) {
    return tree;
  }
  for (const child of tree.children) {
    const found = nodeOf(child, id);
    if (found) {
      return found;
    }
  }
  return undefined;
}

/** Every node id of a tree, depth first. */
function idsOf<N extends { id: string; children: N[] }>(tree: N): string[] {
  return [tree.id, ...tree.children.flatMap((child) => idsOf(child))];
}

describe('useTrace', () => {
  it('never keeps more than 6 requests in flight, across more than 12 references', async () => {
    const refs = Array.from({ length: 13 }, (_, i) => ({ apiVersion: 'v1', kind: 'ConfigMap', name: `cm-${i}` }));
    const objects: Record<string, K8sObject | number> = {
      [nodeId('demo.example.org/v1', 'App', 'demo', 'demo-app')]: composite('demo.example.org/v1', 'App', 'demo-app', 'demo', refs, 'app-uid'),
    };
    for (const ref of refs) {
      objects[nodeId('v1', 'ConfigMap', 'demo', ref.name)] = object('v1', 'ConfigMap', ref.name, 'demo', `uid-${ref.name}`);
    }
    const fake = fakeFetcher({ objects, delayMs: 5 });
    const { result } = renderHook(() => useTrace(NAMESPACED_TARGET, { fetcher: fake.fetcher }));

    await waitFor(() => expect(result.current.status).toBe('loaded'));
    // The root, 13 references, their events and the owned lists: all behind the same limit.
    expect(fake.gets).toHaveLength(14);
    expect(fake.eventLists).toHaveLength(14);
    expect(fake.ownedLists.length).toBeGreaterThan(0);
    expect(MAX_CONCURRENT_REQUESTS).toBe(6);
    expect(fake.peak()).toBeLessThanOrEqual(MAX_CONCURRENT_REQUESTS);
    expect(fake.peak()).toBe(MAX_CONCURRENT_REQUESTS);
    expect(loaded(result).tree.children).toHaveLength(13);
  });

  it('reads references in the composite namespace, or the namespace a Cluster reference names, through nested composites', async () => {
    const root = composite('demo.example.org/v1', 'App', 'demo-app', 'demo', [
      { apiVersion: 'v1', kind: 'Service', name: 'demo-app' },
      { apiVersion: 'vaults.example.org/v1', kind: 'Vault', name: 'box' },
    ]);
    const vault = composite('vaults.example.org/v1', 'Vault', 'box', 'demo', [{ apiVersion: 'v1', kind: 'Secret', name: 'box' }]);
    const namespaced = fakeFetcher({
      objects: {
        [nodeId('demo.example.org/v1', 'App', 'demo', 'demo-app')]: root,
        [nodeId('v1', 'Service', 'demo', 'demo-app')]: object('v1', 'Service', 'demo-app', 'demo'),
        [nodeId('vaults.example.org/v1', 'Vault', 'demo', 'box')]: vault,
        [nodeId('v1', 'Secret', 'demo', 'box')]: object('v1', 'Secret', 'box', 'demo'),
      },
    });
    const namespacedResult = renderHook(() => useTrace(NAMESPACED_TARGET, { fetcher: namespaced.fetcher, now: () => NOW }));
    await waitFor(() => expect(namespacedResult.result.current.status).toBe('loaded'));
    expect(idsOf(loaded(namespacedResult.result).tree)).toEqual([
      nodeId('demo.example.org/v1', 'App', 'demo', 'demo-app'),
      nodeId('v1', 'Service', 'demo', 'demo-app'),
      nodeId('vaults.example.org/v1', 'Vault', 'demo', 'box'),
      nodeId('v1', 'Secret', 'demo', 'box'),
    ]);
    expect(namespaced.gets.map((get) => get.ref.namespace)).toEqual(['demo', 'demo', 'demo', 'demo']);

    const cluster = fakeFetcher({
      objects: {
        [nodeId('demo.example.org/v1', 'ClusterApp', '', 'demo-cluster')]: composite('demo.example.org/v1', 'ClusterApp', 'demo-cluster', '', [
          { apiVersion: 'apps/v1', kind: 'Deployment', name: 'demo-app', namespace: 'prod' },
          { apiVersion: 'v1', kind: 'Namespace', name: 'prod' },
        ]),
        [nodeId('apps/v1', 'Deployment', 'prod', 'demo-app')]: object('apps/v1', 'Deployment', 'demo-app', 'prod'),
        [nodeId('v1', 'Namespace', '', 'prod')]: object('v1', 'Namespace', 'prod', ''),
      },
    });
    const clusterResult = renderHook(() => useTrace(CLUSTER_TARGET, { fetcher: cluster.fetcher }));
    await waitFor(() => expect(clusterResult.result.current.status).toBe('loaded'));
    expect(cluster.gets.map((get) => get.ref.namespace)).toEqual(['', 'prod', '']);
    expect(idsOf(loaded(clusterResult.result).tree)).toEqual([
      nodeId('demo.example.org/v1', 'ClusterApp', '', 'demo-cluster'),
      nodeId('apps/v1', 'Deployment', 'prod', 'demo-app'),
      nodeId('v1', 'Namespace', '', 'prod'),
    ]);
  });

  it('lists owned children by the composite label for the kinds already in the tree only, and lists events by uid', async () => {
    const rootUid = 'app-uid';
    const serviceUid = 'service-uid';
    const namespaceUid = 'ns-uid';
    const owned: K8sObject = {
      ...object('v1', 'Secret', 'connection', 'demo', 'secret-uid'),
      metadata: { name: 'connection', namespace: 'demo', uid: 'secret-uid', labels: { [COMPOSITE_LABEL]: 'demo-app' }, ownerReferences: [{ apiVersion: 'demo.example.org/v1', kind: 'App', name: 'demo-app', uid: rootUid }] },
      // A Secret the API returns whole: the tree must not keep it.
      data: { password: 'hunter2' },
      stringData: { token: 'abc' },
    };
    const event: K8sEvent = {
      apiVersion: 'v1',
      kind: 'Event',
      metadata: { name: 'service-warning', namespace: 'demo' },
      involvedObject: { apiVersion: 'v1', kind: 'Service', name: 'demo-app', namespace: 'demo', uid: serviceUid },
      type: 'Warning',
      reason: 'Unreachable',
      message: 'no endpoints',
    };
    const fake = fakeFetcher({
      objects: {
        [nodeId('demo.example.org/v1', 'App', 'demo', 'demo-app')]: composite('demo.example.org/v1', 'App', 'demo-app', 'demo', [
          { apiVersion: 'v1', kind: 'Service', name: 'demo-app' },
          { apiVersion: 'v1', kind: 'Secret', name: 'box' },
        ], rootUid),
        [nodeId('v1', 'Service', 'demo', 'demo-app')]: object('v1', 'Service', 'demo-app', 'demo', serviceUid),
        [nodeId('v1', 'Secret', 'demo', 'box')]: object('v1', 'Secret', 'box', 'demo'),
      },
      // The Secret kind is in the tree, so its owned objects are listed; the Namespace kind is not.
      owned: [owned, object('v1', 'Namespace', 'elsewhere', '', namespaceUid)],
      events: [event],
    });
    const { result } = renderHook(() => useTrace(NAMESPACED_TARGET, { fetcher: fake.fetcher }));

    await waitFor(() => expect(result.current.status).toBe('loaded'));
    // Kinds and namespaces of the tree: the composite and the Service, both in demo. Nothing else.
    expect(fake.ownedLists.map((list) => [list.kind.apiVersion, list.kind.kind, list.namespace, list.rootName])).toEqual([
      ['demo.example.org/v1', 'App', 'demo', 'demo-app'],
      ['v1', 'Service', 'demo', 'demo-app'],
      ['v1', 'Secret', 'demo', 'demo-app'],
    ]);
    expect(fake.ownedLists.map((list) => list.options.accept ?? null)).toEqual([null, null, SECRET_METADATA_ACCEPT]);
    const { tree } = loaded(result);
    expect(idsOf(tree)).toEqual([
      nodeId('demo.example.org/v1', 'App', 'demo', 'demo-app'),
      nodeId('v1', 'Service', 'demo', 'demo-app'),
      nodeId('v1', 'Secret', 'demo', 'box'),
      nodeId('v1', 'Secret', 'demo', 'connection'),
    ]);
    const service = nodeOf(tree, nodeId('v1', 'Service', 'demo', 'demo-app'));
    expect(service?.events).toEqual([event]);
    expect(fake.eventLists).toEqual([
      { namespace: 'demo', uid: rootUid },
      { namespace: 'demo', uid: serviceUid },
      { namespace: 'demo', uid: 'secret-uid' },
    ]);
    expect(namespaceUid).toBe('ns-uid');
    expect(JSON.stringify(result.current)).not.toContain('hunter2');
    expect(JSON.stringify(result.current)).not.toContain('stringData');
  });

  it('lists the events of a cluster-scoped node in the default namespace', async () => {
    const fake = fakeFetcher({
      objects: {
        [nodeId('demo.example.org/v1', 'ClusterApp', '', 'demo-cluster')]: composite('demo.example.org/v1', 'ClusterApp', 'demo-cluster', '', [
          { apiVersion: 'v1', kind: 'ConfigMap', name: 'settings', namespace: 'demo' },
        ], 'cluster-uid'),
        [nodeId('v1', 'ConfigMap', 'demo', 'settings')]: object('v1', 'ConfigMap', 'settings', 'demo', 'cm-uid'),
      },
    });
    const { result } = renderHook(() => useTrace(CLUSTER_TARGET, { fetcher: fake.fetcher }));
    await waitFor(() => expect(result.current.status).toBe('loaded'));
    expect(fake.eventLists).toEqual([
      { namespace: 'default', uid: 'cluster-uid' },
      { namespace: 'demo', uid: 'cm-uid' },
    ]);
  });

  it('requests a Secret as metadata only and keeps no Secret data in the tree', async () => {
    const secretId = nodeId('v1', 'Secret', 'demo', 'box');
    const fake = fakeFetcher({
      objects: {
        [nodeId('demo.example.org/v1', 'App', 'demo', 'demo-app')]: composite('demo.example.org/v1', 'App', 'demo-app', 'demo', [{ apiVersion: 'v1', kind: 'Secret', name: 'box' }, { apiVersion: 'v1', kind: 'ConfigMap', name: 'settings' }]),
        // What a server that ignores the Accept header would answer.
        [secretId]: { ...object('v1', 'Secret', 'box', 'demo'), data: { password: 'hunter2' }, stringData: { token: 'abc' } },
        // What a PartialObjectMetadata answer looks like: another kind, another API version.
        [nodeId('v1', 'ConfigMap', 'demo', 'settings')]: { apiVersion: 'meta.k8s.io/v1', kind: 'PartialObjectMetadata', metadata: { name: 'settings', namespace: 'demo' } },
      },
    });
    const { result } = renderHook(() => useTrace(NAMESPACED_TARGET, { fetcher: fake.fetcher }));

    await waitFor(() => expect(result.current.status).toBe('loaded'));
    const secretGet = fake.gets.find((get) => get.ref.kind === 'Secret');
    expect(secretGet?.options.accept).toBe(SECRET_METADATA_ACCEPT);
    expect(fake.gets.filter((get) => get.ref.kind !== 'Secret').map((get) => get.options.accept)).toEqual([undefined, undefined]);
    const secret = nodeOf(loaded(result).tree, secretId);
    expect(secret?.presence).toBe('present');
    expect(secret?.object).toEqual({ apiVersion: 'v1', kind: 'Secret', metadata: { name: 'box', namespace: 'demo' } });
    expect(JSON.stringify(result.current)).not.toContain('hunter2');
    expect(JSON.stringify(result.current)).not.toContain('token');
    // A reference names the object it asked for, whatever kind the answer says it is.
    expect(nodeOf(loaded(result).tree, nodeId('v1', 'ConfigMap', 'demo', 'settings'))?.object?.kind).toBe('ConfigMap');
  });

  it('does not request a Secret body again when the API refuses metadata-only answers', async () => {
    const secretId = nodeId('v1', 'Secret', 'demo', 'box');
    const fake = fakeFetcher({
      objects: {
        [nodeId('demo.example.org/v1', 'App', 'demo', 'demo-app')]: composite('demo.example.org/v1', 'App', 'demo-app', 'demo', [{ apiVersion: 'v1', kind: 'Secret', name: 'box' }]),
        [secretId]: 406,
      },
    });
    const { result } = renderHook(() => useTrace(NAMESPACED_TARGET, { fetcher: fake.fetcher }));

    await waitFor(() => expect(result.current.status).toBe('loaded'));
    expect(fake.gets.filter((get) => get.ref.kind === 'Secret')).toHaveLength(1);
    expect(fake.gets.find((get) => get.ref.kind === 'Secret')?.options.accept).toBe(SECRET_METADATA_ACCEPT);
    const secret = nodeOf(loaded(result).tree, secretId);
    expect(secret?.presence).toBe('not-readable');
    expect(secret?.fetchError?.code).toBe(406);
    expect(status(secret!, NOW).status).toBe('Unknown');
  });

  it('records 403 as Forbidden, 404 as Missing and 500 as Unknown with the error text', async () => {
    const forbiddenId = nodeId('v1', 'Service', 'demo', 'forbidden');
    const missingId = nodeId('v1', 'Service', 'demo', 'missing');
    const brokenId = nodeId('v1', 'Service', 'demo', 'broken');
    const offlineId = nodeId('v1', 'Service', 'demo', 'offline');
    const fake = fakeFetcher({
      objects: {
        [nodeId('demo.example.org/v1', 'App', 'demo', 'demo-app')]: composite('demo.example.org/v1', 'App', 'demo-app', 'demo', [
          { apiVersion: 'v1', kind: 'Service', name: 'forbidden' },
          { apiVersion: 'v1', kind: 'Service', name: 'missing' },
          { apiVersion: 'v1', kind: 'Service', name: 'broken' },
          { apiVersion: 'v1', kind: 'Service', name: 'offline' },
        ]),
        [forbiddenId]: 403,
        [missingId]: 404,
        [brokenId]: 500,
        [offlineId]: 0,
      },
    });
    const { result } = renderHook(() => useTrace(NAMESPACED_TARGET, { fetcher: fake.fetcher, now: () => NOW }));

    await waitFor(() => expect(result.current.status).toBe('loaded'));
    const { tree, trace } = loaded(result);
    const forbidden = nodeOf(tree, forbiddenId);
    const missing = nodeOf(tree, missingId);
    const broken = nodeOf(tree, brokenId);
    const offline = nodeOf(tree, offlineId);
    expect(forbidden?.presence).toBe('not-readable');
    expect(forbidden?.fetchError).toEqual({ code: 403, message: 'HTTP 403: the API answered 403 for Service forbidden' });
    expect(status(forbidden!, NOW).status).toBe('Forbidden');
    expect(missing?.presence).toBe('missing');
    expect(missing?.fetchError).toBeUndefined();
    expect(status(missing!, NOW).status).toBe('Missing');
    expect(broken?.presence).toBe('not-readable');
    expect(status(broken!, NOW)).toMatchObject({ status: 'Unknown', message: 'HTTP 500: the API answered 500 for Service broken' });
    expect(offline?.presence).toBe('not-readable');
    expect(status(offline!, NOW)).toMatchObject({ status: 'Unknown', message: 'HTTP 0: the API answered 0 for Service offline' });
    // The rollup, which the view reads, names the same statuses.
    expect(nodeOf(trace.root, forbiddenId)?.nodeStatus).toBe('Forbidden');
    expect(nodeOf(trace.root, missingId)?.nodeStatus).toBe('Missing');
    expect(nodeOf(trace.root, brokenId)?.nodeStatus).toBe('Unknown');
    expect(trace.root.nodeStatus).toBe('Missing');
  });

  it('ends in not-found, error, unavailable or idle instead of a trace', async () => {
    const gone = fakeFetcher({ objects: {} });
    const goneResult = renderHook(() => useTrace(NAMESPACED_TARGET, { fetcher: gone.fetcher }));
    await waitFor(() => expect(goneResult.result.current.status).toBe('not-found'));
    expect(goneResult.result.current.loading).toBe(false);

    const broken = fakeFetcher({ objects: { [nodeId('demo.example.org/v1', 'App', 'demo', 'demo-app')]: 500 } });
    const brokenResult = renderHook(() => useTrace(NAMESPACED_TARGET, { fetcher: broken.fetcher }));
    await waitFor(() => expect(brokenResult.result.current.status).toBe('error'));
    expect(brokenResult.result.current).toMatchObject({ status: 'error', message: 'HTTP 500: the API answered 500 for App demo-app' });

    const previous = (globalThis as { pluginLib?: unknown }).pluginLib;
    delete (globalThis as { pluginLib?: unknown }).pluginLib;
    try {
      const outside = renderHook(() => useTrace(NAMESPACED_TARGET, { fetcher: undefined, watch: false }));
      expect(outside.result.current.status).toBe('unavailable');
      expect(outside.result.current.loading).toBe(false);
    } finally {
      if (previous !== undefined) {
        (globalThis as { pluginLib?: unknown }).pluginLib = previous;
      }
    }

    const idle = renderHook(() => useTrace(null, { fetcher: gone.fetcher }));
    expect(idle.result.current).toMatchObject({ status: 'idle', loading: false });
    // The idle hook read nothing.
    expect(gone.gets).toHaveLength(1);
  });

  it('refresh() reads the trace again and keeps the previous one until the new one arrives', async () => {
    const fake = fakeFetcher({ objects: { [nodeId('demo.example.org/v1', 'App', 'demo', 'demo-app')]: composite('demo.example.org/v1', 'App', 'demo-app', 'demo', []) } });
    const { result } = renderHook(() => useTrace(NAMESPACED_TARGET, { fetcher: fake.fetcher }));
    await waitFor(() => expect(result.current.status).toBe('loaded'));
    expect(fake.gets).toHaveLength(1);

    act(() => result.current.refresh());
    expect(result.current.loading).toBe(true);
    expect(result.current.status).toBe('loaded');
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(fake.gets).toHaveLength(2);
    expect(result.current.status).toBe('loaded');
  });

  it('refetches once for each new resourceVersion of the root, and not for the one it already has', async () => {
    const rootId = nodeId('demo.example.org/v1', 'App', 'demo', 'demo-app');
    const cluster: FakeCluster = {
      objects: {
        [rootId]: composite('demo.example.org/v1', 'App', 'demo-app', 'demo', [{ apiVersion: 'v1', kind: 'Service', name: 'demo-app' }], 'app-uid'),
        [nodeId('v1', 'Service', 'demo', 'demo-app')]: object('v1', 'Service', 'demo-app', 'demo'),
      },
    };
    const fake = fakeFetcher(cluster);
    /** The API moves the root to `version`, then the watch reports it. */
    const move = (version: string) => {
      (cluster.objects[rootId] as K8sObject).metadata.resourceVersion = version;
      act(() => fake.watches[0].report(version));
    };
    const { result, unmount } = renderHook(() => useTrace(NAMESPACED_TARGET, { fetcher: fake.fetcher }));
    await waitFor(() => expect(result.current.status).toBe('loaded'));
    expect(fake.watches).toHaveLength(1);
    expect(fake.watches[0].target).toEqual(NAMESPACED_TARGET);
    const rootGets = () => fake.gets.filter((get) => get.ref.kind === 'App').length;
    expect(rootGets()).toBe(1);

    // The watch's first report is the object as it was read: nothing changes.
    act(() => fake.watches[0].report('42'));
    expect(rootGets()).toBe(1);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    expect(rootGets()).toBe(1);

    move('43');
    await waitFor(() => expect(rootGets()).toBe(2));
    await waitFor(() => expect(result.current.loading).toBe(false));
    // The same version again is not a change.
    act(() => fake.watches[0].report('43'));
    expect(rootGets()).toBe(2);
    move('44');
    await waitFor(() => expect(rootGets()).toBe(3));
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(rootGets()).toBe(3);
    expect(fake.watches).toHaveLength(1);

    unmount();
    expect(fake.watches[0].cancelled).toBe(true);
  });

  it('does not watch when asked not to', async () => {
    const fake = fakeFetcher({ objects: { [nodeId('demo.example.org/v1', 'App', 'demo', 'demo-app')]: composite('demo.example.org/v1', 'App', 'demo-app', 'demo', []) } });
    const { result } = renderHook(() => useTrace(NAMESPACED_TARGET, { fetcher: fake.fetcher, watch: false }));
    await waitFor(() => expect(result.current.status).toBe('loaded'));
    expect(fake.watches).toHaveLength(0);
  });

  it('reads a reference once however many composites name it', async () => {
    const shared = { apiVersion: 'v1', kind: 'ConfigMap', name: 'shared' };
    const fake = fakeFetcher({
      objects: {
        [nodeId('demo.example.org/v1', 'App', 'demo', 'demo-app')]: composite('demo.example.org/v1', 'App', 'demo-app', 'demo', [
          { apiVersion: 'vaults.example.org/v1', kind: 'Vault', name: 'a' },
          { apiVersion: 'vaults.example.org/v1', kind: 'Vault', name: 'b' },
          shared,
        ]),
        [nodeId('vaults.example.org/v1', 'Vault', 'demo', 'a')]: composite('vaults.example.org/v1', 'Vault', 'a', 'demo', [shared]),
        [nodeId('vaults.example.org/v1', 'Vault', 'demo', 'b')]: composite('vaults.example.org/v1', 'Vault', 'b', 'demo', [shared]),
        [nodeId('v1', 'ConfigMap', 'demo', 'shared')]: object('v1', 'ConfigMap', 'shared', 'demo'),
      },
    });
    const { result } = renderHook(() => useTrace(NAMESPACED_TARGET, { fetcher: fake.fetcher }));
    await waitFor(() => expect(result.current.status).toBe('loaded'));
    expect(fake.gets.filter((get) => get.ref.name === 'shared')).toHaveLength(1);
    const { tree } = loaded(result);
    expect(nodeOf(tree, nodeId('vaults.example.org/v1', 'Vault', 'demo', 'a'))?.children).toHaveLength(1);
    expect(nodeOf(tree, nodeId('vaults.example.org/v1', 'Vault', 'demo', 'b'))?.children).toHaveLength(1);
  });
});

describe('fetchTrace', () => {
  it('ends in not-found or error for a root the API does not return, without reading anything else', async () => {
    const gone = fakeFetcher({ objects: {} });
    expect(await fetchTrace(gone.fetcher, NAMESPACED_TARGET)).toEqual({ kind: 'not-found' });
    expect(gone.gets).toHaveLength(1);
    expect(gone.ownedLists).toHaveLength(0);

    const forbidden = fakeFetcher({ objects: { [nodeId('demo.example.org/v1', 'App', 'demo', 'demo-app')]: 403 } });
    expect(await fetchTrace(forbidden.fetcher, NAMESPACED_TARGET)).toEqual({
      kind: 'error',
      message: 'HTTP 403: the API answered 403 for App demo-app',
    });

    const failing = fakeFetcher({ objects: { [nodeId('demo.example.org/v1', 'App', 'demo', 'demo-app')]: 0 } });
    failing.fetcher.get = async () => {
      throw new TypeError('Failed to fetch');
    };
    expect(await fetchTrace(failing.fetcher, NAMESPACED_TARGET)).toEqual({ kind: 'error', message: 'Failed to fetch' });
  });

  it('builds and rolls up the tree with the injected clock', async () => {
    const stuckSince = new Date(NOW - 20 * 60_000).toISOString();
    const root: K8sObject = {
      ...composite('demo.example.org/v1', 'App', 'demo-app', 'demo', [{ apiVersion: 'v1', kind: 'Service', name: 'demo-app' }], 'app-uid'),
      status: { conditions: [{ type: 'Ready', status: 'False', reason: 'Creating', lastTransitionTime: stuckSince }] },
    };
    const fake = fakeFetcher({
      objects: {
        [nodeId('demo.example.org/v1', 'App', 'demo', 'demo-app')]: root,
        [nodeId('v1', 'Service', 'demo', 'demo-app')]: object('v1', 'Service', 'demo-app', 'demo'),
      },
    });
    const load = await fetchTrace(fake.fetcher, NAMESPACED_TARGET, { now: () => NOW });
    expect(load.kind).toBe('trace');
    if (load.kind !== 'trace') {
      return;
    }
    expect(load.resourceVersion).toBe('42');
    expect(load.trace).toEqual(rollup(load.tree, { now: NOW }));
    expect(load.trace.root.nodeStatus).toBe('Stuck');
    expect(nodeOf(load.tree, nodeId('demo.example.org/v1', 'App', 'demo', 'demo-app'))?.object).toEqual(root);
  });
});

describe('secretMetadata', () => {
  it('keeps the metadata and type of a Secret and nothing of its content', () => {
    const secret = secretMetadata({
      apiVersion: 'v1',
      kind: 'Secret',
      metadata: { name: 'box', namespace: 'demo', labels: { team: 'demo' } },
      type: 'kubernetes.io/basic-auth',
      data: { password: 'aGVsbG8=' },
      stringData: { password: 'hello' },
    });
    expect(secret).toEqual({
      apiVersion: 'v1',
      kind: 'Secret',
      metadata: { name: 'box', namespace: 'demo', labels: { team: 'demo' } },
      type: 'kubernetes.io/basic-auth',
    });
  });
});

describe('withFetchErrors', () => {
  it('attaches each error to its node and leaves the other nodes and the input tree alone', () => {
    const leaf: TraceNode = {
      id: nodeId('v1', 'Service', 'demo', 'gone'),
      apiVersion: 'v1',
      kind: 'Service',
      name: 'gone',
      namespace: 'demo',
      presence: 'not-readable',
      events: [],
      children: [],
    };
    const tree: TraceNode = { ...leaf, id: 'root', name: 'root', presence: 'present', children: [leaf] };
    const before = JSON.stringify(tree);
    const failures = new Map([[leaf.id, { code: 500, message: 'HTTP 500: boom' }]]);

    const result = withFetchErrors(tree, failures);
    expect(JSON.stringify(tree)).toBe(before);
    expect(result.children[0]).toMatchObject({ presence: 'not-readable', fetchError: { code: 500, message: 'HTTP 500: boom' } });
    expect(result).toMatchObject({ presence: 'present' });
    expect(result.fetchError).toBeUndefined();
    expect(tree.children[0].fetchError).toBeUndefined();
  });
});

describe('headlampTraceFetcher', () => {
  /** The SDK's own parameter types, so the fake takes what `ApiProxy` takes. */
  type RequestParams = Parameters<HeadlampApiProxy['request']>[1];
  type QueryParams = Parameters<HeadlampApiProxy['request']>[4];
  type StreamErrCb = Parameters<HeadlampApiProxy['streamResult']>[3];

  /** What one `streamResult` call was given, to call back as the API would. */
  interface Stream {
    path: string;
    name: string;
    report: StreamResultsCb;
    fail: StreamErrCb;
  }

  interface Sent {
    path: string;
    params: RequestParams | undefined;
    queryParams: QueryParams | undefined;
    /** Recorded to show the adapter leaves both switches to Headlamp's defaults. */
    autoLogoutOnAuthError: boolean | undefined;
    useCluster: boolean | undefined;
  }

  /** An `ApiProxy` that answers `bodies[path]`, `{ items: [] }` by default, and records every request and stream. */
  function fakeApiProxy(bodies: Record<string, unknown> = {}) {
    const requests: Sent[] = [];
    const streams: Stream[] = [];
    const proxy = {
      async request(path: string, params?: RequestParams, autoLogoutOnAuthError?: boolean, useCluster?: boolean, queryParams?: QueryParams) {
        requests.push({ path, params, queryParams, autoLogoutOnAuthError, useCluster });
        const body = bodies[path];
        if (body instanceof Error) {
          throw body;
        }
        return body ?? { items: [] };
      },
      async streamResult(path: string, name: string, cb: StreamResultsCb, errCb: StreamErrCb) {
        streams.push({ path, name, report: cb, fail: errCb });
        return () => {};
      },
    } satisfies HeadlampApiProxy;
    return { proxy, requests, streams };
  }

  /** Discovery answers: the resource names by kind, per API version. */
  const DISCOVERY: Record<string, unknown> = {
    '/apis/demo.example.org/v1': { resources: [{ name: 'apps', kind: 'App' }, { name: 'apps/status', kind: '' }, { name: 'clusterapps', kind: 'ClusterApp' }] },
    '/api/v1': { resources: [{ name: 'secrets', kind: 'Secret' }, { name: 'events', kind: 'Event' }, { name: 'services', kind: 'Service' }] },
  };

  it('sends the metadata-only Accept header for a Secret and no header otherwise, on the kind resource path', async () => {
    const secretPath = '/api/v1/namespaces/demo/secrets/box';
    const appPath = '/apis/demo.example.org/v1/namespaces/demo/apps/demo-app';
    const { proxy, requests } = fakeApiProxy({ ...DISCOVERY, [secretPath]: { apiVersion: 'meta.k8s.io/v1', kind: 'PartialObjectMetadata', metadata: { name: 'box' } }, [appPath]: { apiVersion: 'demo.example.org/v1', kind: 'App' } });
    const fetcher = headlampTraceFetcher(proxy);

    const secret = await fetcher.get({ apiVersion: 'v1', kind: 'Secret', name: 'box', namespace: 'demo' }, { accept: SECRET_METADATA_ACCEPT });
    const app = await fetcher.get({ apiVersion: 'demo.example.org/v1', kind: 'App', name: 'demo-app', namespace: 'demo' }, {});
    await fetcher.get({ apiVersion: 'demo.example.org/v1', kind: 'ClusterApp', name: 'root', namespace: '' }, {});

    expect(secret).toEqual({ apiVersion: 'meta.k8s.io/v1', kind: 'PartialObjectMetadata', metadata: { name: 'box' } });
    expect(app.kind).toBe('App');
    expect(requests.map((request) => request.path)).toEqual([
      '/api/v1',
      secretPath,
      '/apis/demo.example.org/v1',
      appPath,
      '/apis/demo.example.org/v1/clusterapps/root',
    ]);
    expect(requests[1].params?.headers).toEqual({ Accept: SECRET_METADATA_ACCEPT });
    expect(requests[3].params).toBeUndefined();
    expect(requests[4].params).toBeUndefined();
    // One discovery request per API version, however many objects are read in it.
    expect(requests.filter((request) => request.path === '/apis/demo.example.org/v1')).toHaveLength(1);
  });

  it('lists owned children with the composite label and events with the involvedObject field selector', async () => {
    const { proxy, requests } = fakeApiProxy({ ...DISCOVERY, '/api/v1/namespaces/demo/secrets': { items: [{ apiVersion: 'meta.k8s.io/v1', kind: 'PartialObjectMetadata', metadata: { name: 'connection' } }] } });
    const fetcher = headlampTraceFetcher(proxy);

    const owned = await fetcher.listOwned({ apiVersion: 'v1', kind: 'Secret' }, 'demo', 'demo-app', { accept: SECRET_METADATA_ACCEPT });
    // A metadata-only list names PartialObjectMetadata on each item; the listed kind is what counts.
    expect(owned[0]?.kind).toBe('Secret');
    expect(owned[0]?.apiVersion).toBe('v1');
    await fetcher.listOwned({ apiVersion: 'demo.example.org/v1', kind: 'App' }, '', 'demo-cluster', {});
    await fetcher.listEvents('default', 'uid-1');

    expect(owned).toEqual([{ apiVersion: 'v1', kind: 'Secret', metadata: { name: 'connection' } }]);
    expect(requests.map((request) => [request.path, request.queryParams, request.params?.headers])).toEqual([
      ['/api/v1', undefined, undefined],
      ['/api/v1/namespaces/demo/secrets', { labelSelector: `${COMPOSITE_LABEL}=demo-app` }, { Accept: SECRET_METADATA_ACCEPT }],
      ['/apis/demo.example.org/v1', undefined, undefined],
      ['/apis/demo.example.org/v1/apps', { labelSelector: `${COMPOSITE_LABEL}=demo-cluster` }, undefined],
      ['/api/v1/namespaces/default/events', { fieldSelector: 'involvedObject.uid=uid-1' }, undefined],
    ]);
  });

  it('rejects with the API error and names a kind the cluster does not serve', async () => {
    const error = httpError(403, 'forbidden');
    const { proxy } = fakeApiProxy({ ...DISCOVERY, '/api/v1/namespaces/demo/services/x': error });
    const fetcher = headlampTraceFetcher(proxy);
    await expect(fetcher.get({ apiVersion: 'v1', kind: 'Service', name: 'x', namespace: 'demo' }, {})).rejects.toBe(error);
    await expect(fetcher.get({ apiVersion: 'demo.example.org/v1', kind: 'ClusterBucket', name: 'x', namespace: '' }, {})).rejects.toThrow(
      /does not serve a demo.example.org\/v1 resource for kind ClusterBucket/
    );
  });

  it('watches the root on its list path and reports each resourceVersion', async () => {
    const { proxy, streams } = fakeApiProxy({ ...DISCOVERY });
    const fetcher = headlampTraceFetcher(proxy);
    const seen: Array<string | undefined> = [];

    const stop = await fetcher.watch(CLUSTER_TARGET, (version) => seen.push(version));
    expect(streams.map((stream) => [stream.path, stream.name])).toEqual([['/apis/demo.example.org/v1/clusterapps', 'demo-cluster']]);
    streams[0].report({ kind: 'ClusterApp', metadata: { name: 'demo-cluster', resourceVersion: '7' } });
    streams[0].report({ kind: 'ClusterApp', metadata: { name: 'demo-cluster' } });
    expect(seen).toEqual(['7', undefined]);
    expect(stop).toBeTypeOf('function');
  });
});
