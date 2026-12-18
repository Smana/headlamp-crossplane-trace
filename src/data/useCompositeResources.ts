import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { StreamUpdate } from '@kinvolk/headlamp-plugin/lib/lib/k8s/api/v1/streamingApi';
import { nodeId } from '../trace/build';
import { discoverCompositeKinds, type CompositeKind, type CompositeScope, type SkippedDefinition } from '../trace/discover';
import { status, statusRank, type StatusResult } from '../trace/status';
import type { K8sObject, TraceNode } from '../trace/types';
import { createObjectCache, keyOf, type ObjectCache } from './cache';

/**
 * `useCompositeResources`: the composite resources of a cluster, with the
 * status of each, kept current by watches.
 *
 * The hook lists the `CompositeResourceDefinition`s, takes the `Namespaced`
 * and `Cluster` kinds they define (`discoverCompositeKinds`), and lists the
 * composite resources of each kind, then watches them. Every row's status
 * comes from the composite's own conditions (`Ready`, `Synced`,
 * `Responsive`) through `status` of `src/trace/status.ts`: no composed
 * resource, `Secret` or `Event` is listed here, where v0.1 listed all of
 * them for the whole cluster. The trace view reads the composed resources of
 * the one composite the user opens.
 *
 * All cluster access goes through a `ListAdapter`, one call per kind, which
 * lists the kind and reports every change to it. The default adapter is
 * Headlamp's `ApiProxy`: one list request and one watch per namespace, for
 * the namespaces Headlamp allows, or one cluster-wide list when it allows
 * every namespace. A test or a story injects a fake.
 */

/** The SDK's `ApiProxy` module, whose signatures the default adapter is typed against. */
type ApiProxy = typeof import('@kinvolk/headlamp-plugin/lib/ApiProxy');

/** The SDK's `K8s.cluster` module, where `getAllowedNamespaces` lives. */
type K8sCluster = typeof import('@kinvolk/headlamp-plugin/lib/lib/k8s/cluster');

/** The three Headlamp functions the default adapter calls. */
export interface HeadlampListLib {
  /** `ApiProxy.request(path, params)`: one authenticated request to the cluster, resolving to the parsed body. */
  request: ApiProxy['request'];
  /** `ApiProxy.stream(url, cb, args)`: a watch on the path, handing `cb` every event; `cancel` closes it. */
  stream: ApiProxy['stream'];
  /** `K8s.cluster.getAllowedNamespaces(cluster)`: the namespaces the user is limited to; empty when they are not. */
  getAllowedNamespaces: K8sCluster['getAllowedNamespaces'];
}

/** The members of Headlamp's `pluginLib` the default adapter reads. */
interface HeadlampPluginLib {
  ApiProxy: Pick<ApiProxy, 'request' | 'stream'>;
  K8s: { cluster: Pick<K8sCluster, 'getAllowedNamespaces'> };
}

/** What the adapter lists: one kind, in one cluster, in the namespaces given or everywhere. */
export interface ListRequest {
  kind: CompositeKind;
  /** The cluster of the page, as Headlamp names it. */
  cluster: string;
  /**
   * The namespaces to list a `Namespaced` kind in, one list each. `undefined`
   * lists the kind across the cluster: a `Cluster` kind always, and a
   * `Namespaced` kind when Headlamp allows every namespace.
   */
  namespaces: readonly string[] | undefined;
}

/** What the adapter reports about the kind it was asked for. */
export type ListUpdate =
  /** The kind was listed: `items` is everything the list covers. */
  | {
      type: 'listed';
      /**
       * The namespace the list was limited to, or `undefined` for a list
       * across the cluster. A later `listed` with the same scope replaces
       * everything the earlier one covered.
       */
      namespace: string | undefined;
      items: K8sObject[];
    }
  /** An object of the kind was added or changed; `object` is its new version. */
  | { type: 'upserted'; object: K8sObject }
  /** The object with this `uid` is gone. */
  | { type: 'deleted'; uid: string }
  /** The kind could not be listed or watched. The objects listed before are kept. */
  | { type: 'error'; error: unknown; message: string };

/** The callback an adapter reports through. */
export type ListUpdateHandler = (update: ListUpdate) => void;

/**
 * Lists one kind and watches it, reporting through `onUpdate` until the
 * returned function is called. The first report for a scope is a `listed`;
 * what follows describes changes to it. An adapter reports from no particular
 * thread of its own: React is told of every update by the hook.
 */
export type ListAdapter = (request: ListRequest, onUpdate: ListUpdateHandler) => () => void;

/**
 * The `CompositeResourceDefinition` kind, the one definition kind the hook
 * lists. Every Crossplane v2 installation serves it under `v1`, whichever
 * API version of the composite kinds it defines.
 */
export const COMPOSITE_DEFINITION_KIND: CompositeKind = {
  group: 'apiextensions.crossplane.io',
  version: 'v1',
  apiVersion: 'apiextensions.crossplane.io/v1',
  kind: 'CompositeResourceDefinition',
  plural: 'compositeresourcedefinitions',
  scope: 'Cluster',
};

/** One composite resource in the list. */
export interface CompositeResourceRow {
  /** `apiVersion/kind/namespace/name`, the trace view's identity of the composite. */
  id: string;
  apiVersion: string;
  kind: string;
  /** Empty for a `Cluster` composite. */
  namespace: string;
  name: string;
  scope: CompositeScope;
  /** From the composite's own conditions, and whether they describe an older spec. */
  status: StatusResult;
  /** The composite as the API returned it, for what the list shows beside the status. */
  object: K8sObject;
}

/** The options of `useCompositeResources`. Every one but `cluster` has a Headlamp default. */
export interface UseCompositeResourcesOptions {
  /** The cluster to read, as Headlamp names it in `/c/<cluster>/`. */
  cluster: string;
  /** Lists and watches one kind; `headlampListAdapter` by default. */
  listAdapter?: ListAdapter;
  /** The namespaces the user may list in, for a cluster; empty when every namespace is allowed. */
  getAllowedNamespaces?: (cluster: string) => string[];
  /** The rows shared with the other readers of the same composites. */
  cache?: ObjectCache<CompositeResourceRow>;
  /** The clock `status` reads, for `Stuck` and `Progressing`. */
  now?: () => number;
  /**
   * How long a composite may stay not Ready before it is `Stuck`; the
   * plugin's setting inside Headlamp, and ten minutes anywhere else. A change
   * evaluates every row again.
   */
  stuckThresholdMs?: number;
}

/** What `useCompositeResources` returns. */
export interface UseCompositeResourcesResult {
  /** The composite resources of every traced kind, the worst first. */
  rows: CompositeResourceRow[];
  /** The `LegacyCluster` definitions, whose composites are not listed. */
  skippedLegacyCluster: SkippedDefinition[];
  /** Whether a list is still awaited: the first one, or the one a `refresh` asked for. */
  loading: boolean;
  /** Why part or all of the list could not be read, when something could not. */
  error: string | undefined;
  /** Lists everything again, and evaluates every row again. */
  refresh: () => void;
}

/** The rows of the composite resources, shared by every `useCompositeResources` that does not bring its own cache. */
export const compositeResourceRows = createObjectCache<CompositeResourceRow>();

const NO_OBJECTS: ReadonlyMap<string, K8sObject> = new Map();
const NO_DEFINITIONS: K8sObject[] = [];

/**
 * The composite resources of `cluster`, their statuses and the definitions
 * left out, kept current by watches. See the module for what is listed.
 *
 * The hook never lists a composed resource, a `Secret` or an `Event`.
 */
export function useCompositeResources({
  cluster,
  listAdapter = headlampListAdapter,
  getAllowedNamespaces = headlampAllowedNamespaces,
  cache = compositeResourceRows,
  now = Date.now,
  stuckThresholdMs,
}: UseCompositeResourcesOptions): UseCompositeResourcesResult {
  /** The definitions as listed, and whether the list of them has answered. */
  const [definitions, setDefinitions] = useState<K8sObject[]>(NO_DEFINITIONS);
  const [definitionsListed, setDefinitionsListed] = useState(false);
  /** Every composite resource listed, by `uid`. */
  const [objects, setObjects] = useState<ReadonlyMap<string, K8sObject>>(NO_OBJECTS);
  /** The kinds whose list is awaited. */
  const [pending, setPending] = useState<ReadonlySet<string>>(new Set());
  const [error, setError] = useState<string | undefined>(undefined);
  /** Counts the loads: `refresh` starts another one. */
  const [attempt, setAttempt] = useState(0);

  const discovered = useMemo(() => discoverCompositeKinds(definitions), [definitions]);
  const kindsKey = discovered.kinds.map(kindKey).join(' ');

  // What the effects read when they run, without an inline option restarting
  // them: a new function or array from the caller is picked up by the next
  // run, not by a run of its own.
  const latest = useRef({ listAdapter, getAllowedNamespaces, cache, now, stuckThresholdMs, kinds: discovered.kinds });
  latest.current = { listAdapter, getAllowedNamespaces, cache, now, stuckThresholdMs, kinds: discovered.kinds };

  // The definitions. Their list decides which kinds are subscribed to below.
  useEffect(() => {
    let cancelled = false;
    setDefinitionsListed(false);
    const cancel = latest.current.listAdapter({ kind: COMPOSITE_DEFINITION_KIND, cluster, namespaces: undefined }, (update) => {
      if (cancelled) {
        return;
      }
      if (update.type === 'listed') {
        setDefinitions(update.items);
      } else if (update.type === 'upserted') {
        setDefinitions((previous) => replaceObject(previous, update.object));
      } else if (update.type === 'deleted') {
        setDefinitions((previous) => previous.filter((object) => uidOf(object) !== update.uid));
      } else {
        setError(`Could not list the composite resource definitions: ${update.message}`);
      }
      setDefinitionsListed(true);
    });
    return () => {
      cancelled = true;
      cancel();
    };
  }, [cluster, attempt]);

  // The composite resources, one subscription per kind, for the namespaces allowed.
  useEffect(() => {
    const { listAdapter, getAllowedNamespaces, kinds } = latest.current;
    const allowed = getAllowedNamespaces(cluster);
    // Headlamp's rule: no allowed namespace configured means every namespace is allowed, and one cluster-wide list is made.
    const namespaces = allowed.length > 0 ? allowed : undefined;
    const outstanding = new Set(kinds.map(kindKey));
    setPending(new Set(outstanding));
    // A kind whose definition is gone takes its composites with it.
    setObjects((previous) => filterKind(previous, (object) => kinds.some((kind) => isOfKind(object, kind))));

    let cancelled = false;
    const cancels = kinds.map((kind) => {
      const key = kindKey(kind);
      const settle = () => {
        if (outstanding.delete(key)) {
          setPending(new Set(outstanding));
        }
      };
      return listAdapter({ kind, cluster, namespaces: kind.scope === 'Namespaced' ? namespaces : undefined }, (update) => {
        if (cancelled) {
          return;
        }
        if (update.type === 'listed' || update.type === 'error') {
          settle();
        }
        if (update.type === 'error') {
          setError(`Could not list ${kind.apiVersion} ${kind.kind}s: ${update.message}`);
          return;
        }
        setObjects((previous) => applyUpdate(previous, kind, update));
      });
    });
    return () => {
      cancelled = true;
      cancels.forEach((cancel) => cancel());
    };
  }, [cluster, kindsKey, attempt]);

  // A new threshold evaluates every row again, as a new object does: a row's status may move between `Stuck` and `Progressing`.
  const rows = useMemo(() => {
    const { cache, now } = latest.current;
    const at = now();
    return sortRowsWorstFirst([...objects.values()].map((object) => rowOf(object, at, cache, stuckThresholdMs)));
  }, [objects, stuckThresholdMs]);

  const refresh = useCallback(() => {
    // The next lists rebuild every row, so every status is evaluated again at the new time.
    latest.current.cache.clear();
    setError(undefined);
    setAttempt((previous) => previous + 1);
  }, []);

  return {
    rows,
    skippedLegacyCluster: discovered.skippedLegacyCluster,
    loading: !definitionsListed || pending.size > 0,
    error,
    refresh,
  };
}

/**
 * The row of one composite resource: its identity, and the status of its own
 * conditions. A row already computed for this version of the object, with
 * the same stuck threshold, is reused: the threshold is part of the entry's
 * key, since the same version of an object is `Stuck` under one threshold and
 * `Progressing` under another.
 */
export function rowOf(
  object: K8sObject,
  now: number,
  cache: ObjectCache<CompositeResourceRow>,
  stuckThresholdMs?: number
): CompositeResourceRow {
  const key = keyOf(object);
  const version = key === undefined ? undefined : stuckThresholdMs === undefined ? key.resourceVersion : `${key.resourceVersion}|${stuckThresholdMs}`;
  const cached = key === undefined || version === undefined ? undefined : cache.get(key.uid, version);
  if (cached !== undefined) {
    return cached;
  }
  const node: TraceNode = {
    id: nodeId(object.apiVersion, object.kind, object.metadata.namespace ?? '', object.metadata.name),
    apiVersion: object.apiVersion,
    kind: object.kind,
    name: object.metadata.name,
    namespace: object.metadata.namespace ?? '',
    uid: object.metadata.uid,
    presence: 'present',
    object,
    events: [],
    children: [],
  };
  const row: CompositeResourceRow = {
    id: node.id,
    apiVersion: node.apiVersion,
    kind: node.kind,
    namespace: node.namespace,
    name: node.name,
    scope: node.namespace === '' ? 'Cluster' : 'Namespaced',
    status: status(node, now, stuckThresholdMs),
    object,
  };
  if (key !== undefined && version !== undefined) {
    cache.set(key.uid, version, row);
  }
  return row;
}

/**
 * The rows worst first: by `statusRank`, then by kind, namespace and name in
 * code point order, so the order never depends on the input or on a locale.
 * The input is not mutated.
 */
export function sortRowsWorstFirst(rows: readonly CompositeResourceRow[]): CompositeResourceRow[] {
  return [...rows].sort(
    (a, b) =>
      statusRank(a.status.status) - statusRank(b.status.status) ||
      compareText(a.kind, b.kind) ||
      compareText(a.namespace, b.namespace) ||
      compareText(a.name, b.name)
  );
}

/**
 * The adapter the hook uses inside Headlamp: one list request and one watch
 * per namespace through `ApiProxy`, for the namespaces of the request, or
 * one cluster-wide list and watch when there are none. Outside Headlamp,
 * where there is no plugin library, every request ends in an `error` update.
 */
export function headlampListAdapter(request: ListRequest, onUpdate: ListUpdateHandler): () => void {
  const lib = headlampListLib();
  if (lib === null) {
    onUpdate({ type: 'error', error: undefined, message: 'Headlamp is not running: there is no plugin library to list from.' });
    return () => {};
  }
  const scopes = request.kind.scope === 'Cluster' || !request.namespaces || request.namespaces.length === 0 ? [undefined] : request.namespaces;
  const cancels = scopes.map((namespace) => watchKind(lib, request.kind, request.cluster, namespace, onUpdate));
  return () => cancels.forEach((cancel) => cancel());
}

/** The namespaces Headlamp allows in `cluster`, through `K8s.cluster.getAllowedNamespaces`; every namespace outside Headlamp. */
export function headlampAllowedNamespaces(cluster: string): string[] {
  return headlampListLib()?.getAllowedNamespaces(cluster) ?? [];
}

/**
 * Headlamp's plugin library as far as the default adapter reads it, from
 * `globalThis.pluginLib`, or `null` when it is not there or lacks one of the
 * three functions. Read when a list starts, never imported: the SDK's module
 * needs a browser, and Headlamp hands the plugin the library as a global.
 */
export function headlampListLib(): HeadlampListLib | null {
  const lib: unknown = Reflect.get(globalThis, 'pluginLib');
  if (!isHeadlampPluginLib(lib)) {
    return null;
  }
  return {
    request: lib.ApiProxy.request,
    stream: lib.ApiProxy.stream,
    getAllowedNamespaces: lib.K8s.cluster.getAllowedNamespaces,
  };
}

/** Whether `value` carries the `ApiProxy` and `K8s.cluster` functions the adapter calls. */
function isHeadlampPluginLib(value: unknown): value is HeadlampPluginLib {
  const proxy = member(value, 'ApiProxy');
  const cluster = member(member(value, 'K8s'), 'cluster');
  return (
    typeof member(proxy, 'request') === 'function' &&
    typeof member(proxy, 'stream') === 'function' &&
    typeof member(cluster, 'getAllowedNamespaces') === 'function'
  );
}

/** The value of `name` on `value` when `value` is an object, else `undefined`. */
function member(value: unknown, name: string): unknown {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>)[name] : undefined;
}

/**
 * Lists one kind in `namespace` (or across the cluster) and watches it from
 * the list's `resourceVersion`, as Headlamp's own lists do. Returns the
 * function that stops both, which also stops a list still in flight.
 */
function watchKind(
  lib: HeadlampListLib,
  kind: CompositeKind,
  cluster: string,
  namespace: string | undefined,
  onUpdate: ListUpdateHandler
): () => void {
  let cancelled = false;
  let cancelStream: (() => void) | undefined;
  const cancel = () => {
    cancelled = true;
    cancelStream?.();
  };
  void run();
  return cancel;

  async function run(): Promise<void> {
    const path = listPath(kind, namespace);
    try {
      const body = await lib.request(path, { cluster });
      if (cancelled) {
        return;
      }
      const list = listed(body, kind);
      onUpdate({ type: 'listed', namespace, items: list.items });
      const watch = list.resourceVersion === '' ? `${path}?watch=1` : `${path}?watch=1&resourceVersion=${encodeURIComponent(list.resourceVersion)}`;
      cancelStream = lib.stream<StreamUpdate<K8sObject>>(watch, onWatch, { cluster, isJson: true }).cancel;
    } catch (error) {
      if (!cancelled) {
        onUpdate({ type: 'error', error, message: describeError(error) });
      }
    }
  }

  function onWatch(update: StreamUpdate<K8sObject>): void {
    if (cancelled) {
      return;
    }
    switch (update?.type) {
      case 'ADDED':
      case 'MODIFIED':
        onUpdate({ type: 'upserted', object: itemOf(update.object, kind) });
        return;
      case 'DELETED':
        onUpdate({ type: 'deleted', uid: uidOf(update.object) });
        return;
      default:
        // An ERROR event ends the watch: the API server no longer serves the list's resourceVersion
        // (410 Gone, after a change was missed). The only way forward is to list again, which
        // replaces what the earlier list covered and watches from the new resourceVersion.
        cancelStream?.();
        void run();
    }
  }
}

/** The API path of a kind's list: in one namespace, or across the cluster. */
function listPath(kind: CompositeKind, namespace: string | undefined): string {
  const root = kind.group === '' ? `/api/${kind.version}` : `/apis/${kind.group}/${kind.version}`;
  const scope = namespace === undefined ? '' : `/namespaces/${encodeURIComponent(namespace)}`;
  return `${root}${scope}/${kind.plural}`;
}

/** A list body as the adapter reports it: its `items`, each carrying the listed kind's `apiVersion` and `kind`, and the `resourceVersion` to watch from. */
function listed(body: unknown, kind: CompositeKind): { items: K8sObject[]; resourceVersion: string } {
  const items = member(body, 'items');
  const resourceVersion = member(member(body, 'metadata'), 'resourceVersion');
  return {
    items: Array.isArray(items) ? items.map((item: unknown) => itemOf(item, kind)) : [],
    resourceVersion: typeof resourceVersion === 'string' ? resourceVersion : '',
  };
}

/** One listed object as the hook keeps it: an object of the listed kind, in the shape of `K8sObject`. */
function itemOf(value: unknown, kind: CompositeKind): K8sObject {
  // A Kubernetes List puts `apiVersion` and `kind` on its envelope alone, not on each item.
  const object = record(value);
  return {
    ...object,
    apiVersion: text(object.apiVersion) ?? kind.apiVersion,
    kind: text(object.kind) ?? kind.kind,
    // What the API server returns for an item of the list is an object of the listed kind.
  } as K8sObject;
}

/** A non-empty string, or `undefined`. */
function text(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

/** A plain object, or an empty one when `value` is not one. */
function record(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
}

/** The `uid` of an object, or its `apiVersion/kind/namespace/name` when the API server gave it none. */
function uidOf(object: K8sObject): string {
  return object.metadata.uid || nodeId(object.apiVersion, object.kind, object.metadata.namespace ?? '', object.metadata.name);
}

/** Whether `object` is of `kind`: the same `apiVersion` and `kind`. */
function isOfKind(object: K8sObject, kind: CompositeKind): boolean {
  return object.apiVersion === kind.apiVersion && object.kind === kind.kind;
}

/** A key for a kind in the sets of the hook. */
function kindKey(kind: CompositeKind): string {
  return `${kind.apiVersion}|${kind.kind}`;
}

/** `objects` with every object `keep` rejects left out. */
function filterKind(objects: ReadonlyMap<string, K8sObject>, keep: (object: K8sObject) => boolean): ReadonlyMap<string, K8sObject> {
  const next = new Map<string, K8sObject>();
  for (const [uid, object] of objects) {
    if (keep(object)) {
      next.set(uid, object);
    }
  }
  return next;
}

/** `objects` after `update` to `kind`: a new map when anything changed, `objects` itself when nothing did. */
function applyUpdate(objects: ReadonlyMap<string, K8sObject>, kind: CompositeKind, update: ListUpdate): ReadonlyMap<string, K8sObject> {
  if (update.type === 'upserted') {
    const next = new Map(objects);
    next.set(uidOf(update.object), update.object);
    return next;
  }
  if (update.type === 'deleted') {
    if (!objects.has(update.uid)) {
      return objects;
    }
    const next = new Map(objects);
    next.delete(update.uid);
    return next;
  }
  if (update.type === 'error') {
    return objects;
  }
  // A list replaces what it covers: the kind in its namespace, or the kind everywhere.
  const covered = (object: K8sObject) =>
    isOfKind(object, kind) && (update.namespace === undefined || object.metadata.namespace === update.namespace);
  const next = new Map<string, K8sObject>();
  for (const [uid, object] of objects) {
    if (!covered(object)) {
      next.set(uid, object);
    }
  }
  for (const object of update.items) {
    next.set(uidOf(object), object);
  }
  return next;
}

/** `objects` with `object` in place of the one with the same `uid`, or added. */
function replaceObject(objects: K8sObject[], object: K8sObject): K8sObject[] {
  const uid = uidOf(object);
  const index = objects.findIndex((candidate) => uidOf(candidate) === uid);
  if (index === -1) {
    return [...objects, object];
  }
  const next = [...objects];
  next[index] = object;
  return next;
}

/** An error's message, whatever the API or the adapter rejected with. */
function describeError(error: unknown): string {
  return typeof error === 'object' && error !== null && 'message' in error && typeof error.message === 'string'
    ? error.message
    : String(error);
}

/** Code point order, so the result does not depend on a locale. */
function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
