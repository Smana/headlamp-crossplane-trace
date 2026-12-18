import { useCallback, useEffect, useRef, useState } from 'react';
import { buildTrace, nodeId } from '../trace/build';
import { splitApiVersion } from '../trace/discover';
import { rollup, type TraceRollup } from '../trace/rollup';
import type { K8sEvent, K8sObject, ResourceRef, TraceFetchError, TraceNode } from '../trace/types';

/**
 * Fetches the trace of one composite resource from the cluster, through
 * Headlamp's `ApiProxy` by default, and keeps it up to date.
 *
 * This is the only place that reads a trace: the hook fetches the root and
 * each `spec.crossplane.resourceRefs` entry by name, at most
 * `MAX_CONCURRENT_REQUESTS` at a time, lists the objects the composite owns
 * for the kinds already in the tree, lists the events of each node by
 * `involvedObject.uid`, and never lets a `Secret` body into React state. The
 * cluster access sits behind the `TraceFetcher` seam, so a test injects a fake
 * and the Headlamp adapter is tested on its own.
 */

/**
 * The composite resource to trace: `apiVersion/kind` of a composite, its name
 * and, for a `Namespaced` one, its namespace. A target without a `namespace`
 * is a `Cluster` composite.
 */
export interface TraceTarget {
  apiVersion: string;
  kind: string;
  name: string;
  /** Absent for a cluster-scoped composite. */
  namespace?: string;
}

/** A reference to one object of the cluster: a `TraceTarget` whose namespace is always known (`''` for a cluster-scoped object). */
export interface TraceRef {
  apiVersion: string;
  kind: string;
  name: string;
  /** `''` for a cluster-scoped object. */
  namespace: string;
}

/** A kind of object, as `listOwned` names it. */
export interface TraceKind {
  apiVersion: string;
  kind: string;
}

/** Options of `TraceFetcher.get` and `TraceFetcher.listOwned`. */
export interface ReadOptions {
  /**
   * The `Accept` header to send. A `Secret` is asked for with
   * `SECRET_METADATA_ACCEPT`, so the API server answers with its metadata alone.
   */
  accept?: string;
}

/**
 * The cluster access a trace needs. `get` rejects with the API server's error,
 * which carries its HTTP status as a numeric `status` (Headlamp's `ApiError`)
 * or `code`; the other methods resolve to what the API returned.
 */
export interface TraceFetcher {
  /** Reads one object by name, in its namespace or cluster-wide when `namespace` is `''`. */
  get(ref: TraceRef, options: ReadOptions): Promise<K8sObject>;
  /**
   * Lists the objects of one kind carrying the label `crossplane.io/composite=<rootName>`,
   * in `namespace` or across the cluster when it is `''`.
   */
  listOwned(kind: TraceKind, namespace: string, rootName: string, options: ReadOptions): Promise<K8sObject[]>;
  /** Lists the events whose `involvedObject.uid` is `uid`, in `namespace`. */
  listEvents(namespace: string, uid: string): Promise<K8sEvent[]>;
  /**
   * Watches one object and reports the `metadata.resourceVersion` of every
   * version the API sends, including the current one. Resolves to a function
   * that ends the watch.
   */
  watch(target: TraceTarget, onResourceVersion: (resourceVersion: string | undefined) => void): Promise<() => void> | (() => void);
}

/** How many cluster requests a trace keeps in flight at once, whatever the number of references. */
export const MAX_CONCURRENT_REQUESTS = 6;

/**
 * Asks the API server for a `PartialObjectMetadata`: the metadata of an
 * object and nothing else, so a `Secret` is read without its `data`.
 */
export const SECRET_METADATA_ACCEPT = 'application/json;as=PartialObjectMetadata;g=meta.k8s.io;v=v1';

/** The label every composed resource carries, with the name of its composite. */
export const COMPOSITE_LABEL = 'crossplane.io/composite';

/** The namespace whose events a cluster-scoped object's are listed from: the API needs one. */
export const CLUSTER_SCOPED_EVENTS_NAMESPACE = 'default';

/** The kind whose body is never read. */
const SECRET_KIND = 'Secret';

/** What reading a trace from the cluster ended in. */
export type TraceLoad =
  /** The root was read; its tree is built and rolled up, including the children the API did not return. */
  | { kind: 'trace'; tree: TraceNode; trace: TraceRollup; resourceVersion: string | undefined }
  /** The API answered 404 for the root. */
  | { kind: 'not-found' }
  /** The root could not be read for any other reason, or the fetch itself failed. */
  | { kind: 'error'; message: string };

/** Options of `fetchTrace` and `useTrace`. */
export interface TraceOptions {
  /** The cluster access to use; Headlamp's `ApiProxy` when absent, and no fetcher at all outside Headlamp. */
  fetcher?: TraceFetcher;
  /** The clock the statuses are evaluated with, in milliseconds since the epoch. Defaults to `Date.now`. */
  now?: () => number;
  /** Whether to watch the root and refetch when it changes; on by default. */
  watch?: boolean;
  /**
   * How long a node may stay not failing and not Ready before it is `Stuck`;
   * ten minutes by default. A change reads the trace again, as a change of
   * the root does, so that every node is evaluated with the new threshold.
   */
  stuckThresholdMs?: number;
}

/** The state of a `useTrace` call. */
export type UseTraceState =
  /** There is no target. */
  | { status: 'idle' }
  /** The target's trace is being read for the first time. */
  | { status: 'loading'; target: TraceTarget }
  /** The trace is read. A later `refresh()` keeps this state until the new trace arrives. */
  | { status: 'loaded'; target: TraceTarget; tree: TraceNode; trace: TraceRollup }
  /** The API answered 404 for the target. */
  | { status: 'not-found'; target: TraceTarget }
  /** The target could not be read, or the fetch failed; `message` says why. */
  | { status: 'error'; target: TraceTarget; message: string }
  /** Nothing can reach a cluster from here: Headlamp's `ApiProxy` is absent. */
  | { status: 'unavailable'; target: TraceTarget; message: string };

/** What `useTrace` returns: its state, whether a read is in flight, and `refresh`. */
export type UseTraceResult = UseTraceState & {
  /** Whether a trace is being read, a first one or a refresh. */
  loading: boolean;
  /** Reads the trace again. */
  refresh: () => void;
};

/** The stable id of a reference: `apiVersion/kind/namespace/name`. */
export function refId(ref: TraceRef): string {
  return nodeId(ref.apiVersion, ref.kind, ref.namespace, ref.name);
}

/**
 * Reads the trace of `target` through `fetcher` and builds its tree.
 *
 * The root is read first. Then every `spec.crossplane.resourceRefs` entry is
 * read by name, recursively through nested composites: in the namespace the
 * reference names, otherwise in the referencing object's own namespace, so a
 * `Cluster` composite's references are followed where they point and a
 * `Namespaced` composite's in its namespace. A reference read more than once
 * is fetched once.
 *
 * Once every reference is read, the objects the composite owns are listed by
 * the `crossplane.io/composite` label, for each kind and namespace already in
 * the tree and for no other, so no kind is listed cluster-wide. Then the
 * events of every object with a `uid` are listed by `involvedObject.uid`, in
 * the object's namespace or, for a cluster-scoped object, in `default`.
 *
 * Every request goes through the same gate, so never more than
 * `MAX_CONCURRENT_REQUESTS` are in flight. A `Secret` is requested as
 * metadata alone (`SECRET_METADATA_ACCEPT`) and whatever comes back is
 * stripped of `data` and `stringData` before it reaches the tree.
 *
 * A reference the API did not return stays in the tree: `presence` is
 * `'missing'` after a 404 and `'not-readable'` after anything else, with the
 * error in `fetchError`, which the status model reads as `Forbidden` for a
 * 403 and `Unknown` with the error text otherwise.
 */
export async function fetchTrace(
  fetcher: TraceFetcher,
  target: TraceTarget,
  options: Pick<TraceOptions, 'now' | 'stuckThresholdMs'> = {}
): Promise<TraceLoad> {
  const run = limiter(MAX_CONCURRENT_REQUESTS);
  const objects = new Map<string, K8sObject>();
  /** Why an object the tree names could not be read, by id. */
  const failures = new Map<string, TraceFetchError>();
  /** The ids the API answered 404 for. */
  const missing = new Set<string>();
  const reads = new Map<string, Promise<void>>();

  async function readObject(ref: TraceRef): Promise<void> {
    let object: K8sObject;
    try {
      object = await run(() => fetcher.get(ref, acceptFor(ref.kind)));
    } catch (error) {
      recordFailure(refId(ref), error, failures, missing);
      return;
    }
    object = normalise(object, ref);
    objects.set(refId(ref), object);
    await Promise.all(refsOf(object).map((child) => read(child)));
  }

  /** Reads `ref` once: a second reference to an object being read waits for that read. */
  function read(ref: TraceRef): Promise<void> {
    const id = refId(ref);
    if (objects.has(id) || failures.has(id) || missing.has(id)) {
      return Promise.resolve();
    }
    const reading = reads.get(id);
    if (reading) {
      return reading;
    }
    const started = readObject(ref).then(() => {
      reads.delete(id);
    });
    reads.set(id, started);
    return started;
  }

  const rootRef: TraceRef = { ...target, namespace: target.namespace ?? '' };
  let root: K8sObject;
  try {
    root = normalise(await run(() => fetcher.get(rootRef, acceptFor(rootRef.kind))), rootRef);
  } catch (error) {
    const code = httpStatusOf(error);
    if (code === 404) {
      return { kind: 'not-found' };
    }
    return { kind: 'error', message: describeError(code, error) };
  }
  objects.set(refId(rootRef), root);
  await Promise.all(refsOf(root).map((child) => read(child)));

  // The owned objects, for each kind and namespace the tree already has: a
  // composed resource carries the composite's name as a label and an owner
  // reference the tree builder follows.
  const scopes = new Map<string, { kind: TraceKind; namespace: string }>();
  for (const object of objects.values()) {
    const scope = { kind: { apiVersion: object.apiVersion, kind: object.kind }, namespace: object.metadata.namespace ?? '' };
    scopes.set(`${object.apiVersion}|${object.kind}|${scope.namespace}`, scope);
  }
  const owned: K8sObject[] = [];
  await Promise.all(
    [...scopes.values()].map((scope) =>
      run(async () => {
        let items: K8sObject[];
        try {
          items = await fetcher.listOwned(scope.kind, scope.namespace, root.metadata.name, acceptFor(scope.kind.kind));
        } catch {
          // A list is a complement to the references: one that fails adds nothing.
          return;
        }
        for (const item of items) {
          // The kind is the listed one: a metadata-only answer names PartialObjectMetadata.
          const ref: TraceRef = {
            apiVersion: scope.kind.apiVersion,
            kind: scope.kind.kind,
            name: item.metadata.name,
            namespace: item.metadata.namespace ?? '',
          };
          const id = refId(ref);
          if (!objects.has(id) && !failures.has(id) && !missing.has(id)) {
            const object = normalise(item, ref);
            objects.set(id, object);
            owned.push(object);
          }
        }
      })
    )
  );
  // An owned object can be a composite too: its references are read like any other.
  await Promise.all(owned.flatMap((object) => refsOf(object).map((child) => read(child))));

  const events: K8sEvent[] = [];
  await Promise.all(
    [...objects.values()].flatMap((object) => {
      const uid = object.metadata.uid;
      if (uid === undefined) {
        return [];
      }
      const namespace = object.metadata.namespace || CLUSTER_SCOPED_EVENTS_NAMESPACE;
      return [
        run(async () => {
          try {
            events.push(...(await fetcher.listEvents(namespace, uid)));
          } catch {
            // Events explain a status; without them the status stands on its own.
          }
        }),
      ];
    })
  );

  const tree = withFetchErrors(
    buildTrace(root, [...objects.values()], events, new Set(failures.keys())),
    failures
  );
  const resourceVersion = root.metadata.resourceVersion;
  return {
    kind: 'trace',
    tree,
    trace: rollup(tree, { now: options.now?.(), thresholdMs: options.stuckThresholdMs }),
    resourceVersion: typeof resourceVersion === 'string' ? resourceVersion : undefined,
  };
}

/** What a `Secret` is requested with: metadata alone. Anything else is requested whole. */
function acceptFor(kind: string): ReadOptions {
  return kind === SECRET_KIND ? { accept: SECRET_METADATA_ACCEPT } : {};
}

/** `spec.crossplane.resourceRefs` of an object, each resolved to the namespace it is read in. */
function refsOf(object: K8sObject): TraceRef[] {
  const namespace = object.metadata.namespace ?? '';
  return (object.spec?.crossplane?.resourceRefs ?? []).map((child: ResourceRef) => childRef(child, namespace));
}

/** The reference `ref` of an object in `namespace`, read where `./build.ts` reads it. */
function childRef(ref: ResourceRef, namespace: string): TraceRef {
  return { apiVersion: ref.apiVersion, kind: ref.kind, name: ref.name, namespace: ref.namespace ?? namespace };
}

/**
 * The object as the tree keeps it, named as the reference asked for it: a
 * `Secret` without its body. A metadata-only answer names the kind
 * `PartialObjectMetadata`, so the kind and API version come from the
 * reference.
 */
function normalise(object: K8sObject, ref: TraceRef): K8sObject {
  if (ref.kind === SECRET_KIND) {
    return { ...secretMetadata(object), apiVersion: ref.apiVersion, kind: ref.kind };
  }
  return { ...object, apiVersion: ref.apiVersion, kind: ref.kind };
}

/**
 * A `Secret` reduced to what the tree shows: its metadata and type. `data`
 * and `stringData` are removed even though a metadata-only request never
 * returns them, so a server that ignores the `Accept` header cannot put a
 * Secret's content into the trace.
 */
export function secretMetadata(secret: K8sObject): K8sObject {
  const metadata: K8sObject = { ...secret, kind: SECRET_KIND };
  delete metadata.data;
  delete metadata.stringData;
  return metadata;
}

/** Remembers why the object `id` could not be read: a 404 makes it missing, anything else not readable. */
function recordFailure(id: string, error: unknown, failures: Map<string, TraceFetchError>, missing: Set<string>): void {
  const code = httpStatusOf(error);
  if (code === 404) {
    missing.add(id);
    return;
  }
  failures.set(id, { ...(code === undefined ? {} : { code }), message: describeError(code, error) });
}

/**
 * The HTTP status of a failed request, when the rejection carries one: a
 * numeric `status` (Headlamp's `ApiError`) or `code`. `undefined` otherwise.
 */
export function httpStatusOf(error: unknown): number | undefined {
  if (typeof error !== 'object' || error === null) {
    return undefined;
  }
  for (const key of ['status', 'code']) {
    const value = (error as Record<string, unknown>)[key];
    if (typeof value === 'number') {
      return value;
    }
  }
  return undefined;
}

/** The text of a failed request: the API server's message, or the fetch failure's, with its status. */
export function describeError(code: number | undefined, error: unknown): string {
  const message =
    typeof error === 'object' && error !== null && 'message' in error && typeof error.message === 'string'
      ? error.message
      : String(error);
  return code === undefined ? message : `HTTP ${code}: ${message}`;
}

/**
 * The tree with the error of each object the API did not return attached to
 * its node, which `buildTrace` leaves as `'not-readable'` without one. Returns
 * a new tree; `tree` is not modified.
 */
export function withFetchErrors(tree: TraceNode, failures: ReadonlyMap<string, TraceFetchError>): TraceNode {
  const fetchError = failures.get(tree.id);
  return {
    ...tree,
    ...(fetchError === undefined ? {} : { presence: 'not-readable' as const, fetchError }),
    children: tree.children.map((child) => withFetchErrors(child, failures)),
  };
}

/**
 * The gate every request of a trace passes through: `task` starts at once
 * while fewer than `max` are in flight, and otherwise when one of them ends
 * hands its slot over.
 */
function limiter(max: number) {
  let inFlight = 0;
  const waiting: Array<() => void> = [];
  return function run<T>(task: () => Promise<T>): Promise<T> {
    const start = (): Promise<T> => {
      inFlight++;
      const done = task().finally(() => {
        inFlight--;
        waiting.shift()?.();
      });
      return done;
    };
    if (inFlight < max) {
      return start();
    }
    return new Promise<T>((resolve) => {
      waiting.push(() => resolve(start()));
    });
  };
}

/** The SDK's `ApiProxy` module, which `headlampTraceFetcher` takes the two functions it needs from. */
type ApiProxyModule = typeof import('@kinvolk/headlamp-plugin/lib/ApiProxy');

/** Headlamp's `ApiProxy`, as far as a trace uses it: `request` and `streamResult`, by the SDK's own signatures. */
export type HeadlampApiProxy = Pick<ApiProxyModule, 'request' | 'streamResult'>;

/**
 * Adapts Headlamp's `ApiProxy` to `TraceFetcher`.
 *
 * The plural name of each kind comes from one discovery request per API
 * version, `GET /apis/<group>/<version>` or `/api/<version>`, remembered for
 * the fetcher's lifetime. A `get` with an `accept` sends it as the `Accept`
 * header of the request. The label and field selectors go as query
 * parameters. The watch is `streamResult` on the kind's list path, which
 * reports the object and then every change to it.
 */
export function headlampTraceFetcher(proxy: HeadlampApiProxy): TraceFetcher {
  const plurals = new Map<string, Promise<Map<string, string>>>();

  async function listPath(ref: TraceKind & { namespace: string }): Promise<string> {
    const { group, version } = splitApiVersion(ref.apiVersion);
    const root = group === '' ? `/api/${version}` : `/apis/${group}/${version}`;
    const plural = await pluralOf(ref.apiVersion, ref.kind);
    return ref.namespace === ''
      ? `${root}/${plural}`
      : `${root}/namespaces/${encodeURIComponent(ref.namespace)}/${plural}`;
  }

  /** The plural resource name of `kind` in `apiVersion`, from discovery. */
  async function pluralOf(apiVersion: string, kind: string): Promise<string> {
    let known = plurals.get(apiVersion);
    if (!known) {
      known = apiResources(proxy, apiVersion);
      plurals.set(apiVersion, known);
    }
    const plural = (await known).get(kind);
    if (plural === undefined) {
      throw new Error(`The cluster does not serve a ${apiVersion} resource for kind ${kind}.`);
    }
    return plural;
  }

  return {
    async get(ref, options) {
      const path = `${await listPath(ref)}/${encodeURIComponent(ref.name)}`;
      return asObject(await proxy.request(path, options.accept === undefined ? undefined : { headers: { Accept: options.accept } }));
    },
    async listOwned(kind, namespace, rootName, options) {
      const path = await listPath({ ...kind, namespace });
      const params = options.accept === undefined ? undefined : { headers: { Accept: options.accept } };
      const body = await proxy.request(path, params, undefined, undefined, { labelSelector: `${COMPOSITE_LABEL}=${rootName}` });
      return listItems(body).map((item) => ({ ...item, apiVersion: kind.apiVersion, kind: kind.kind }));
    },
    async listEvents(namespace, uid) {
      const body = await proxy.request(
        `/api/v1/namespaces/${encodeURIComponent(namespace)}/events`,
        undefined,
        undefined,
        undefined,
        { fieldSelector: `involvedObject.uid=${uid}` }
      );
      return listItems<K8sEvent>(body);
    },
    async watch(target, onResourceVersion) {
      const ref: TraceRef = { apiVersion: target.apiVersion, kind: target.kind, name: target.name, namespace: target.namespace ?? '' };
      const path = await listPath(ref);
      return proxy.streamResult(path, ref.name, (object) => onResourceVersion(object?.metadata?.resourceVersion), () => {});
    },
  };
}

/** `GET /apis/<group>/<version>`, or `/api/<version>` for the core group: the resource names by kind. */
async function apiResources(proxy: HeadlampApiProxy, apiVersion: string): Promise<Map<string, string>> {
  const { group, version } = splitApiVersion(apiVersion);
  const body = await proxy.request(group === '' ? `/api/${version}` : `/apis/${group}/${version}`);
  const resources: unknown = asObject(body).resources;
  const byKind = new Map<string, string>();
  for (const resource of Array.isArray(resources) ? (resources as Array<Record<string, unknown>>) : []) {
    const name = resource.name;
    // Subresources such as `deployments/status` have a slash and no kind of their own.
    if (typeof name === 'string' && !name.includes('/') && typeof resource.kind === 'string') {
      byKind.set(resource.kind, name);
    }
  }
  return byKind;
}

/** The `items` of a Kubernetes list body, or an empty list when the body has none. */
function listItems<T = K8sObject>(body: unknown): T[] {
  const items: unknown = asObject(body).items;
  return Array.isArray(items) ? (items as T[]) : [];
}

/** The body of a request as an object, when the API sent one. */
function asObject(body: unknown): K8sObject {
  if (typeof body !== 'object' || body === null) {
    throw new Error('The API server did not answer with an object.');
  }
  return body as K8sObject;
}

/**
 * `useTrace(target)`: the trace of the composite resource `target`, read
 * through `options.fetcher` or Headlamp's `ApiProxy`, and read again whenever
 * the root's `metadata.resourceVersion` changes or `refresh()` is called.
 *
 * The result's `status` is `'idle'` without a target, `'unavailable'` outside
 * Headlamp, `'loading'` until the first trace arrives, then `'loaded'`,
 * `'not-found'` or `'error'`. A refresh keeps the previous trace in place
 * with `loading` set, so the view does not blink. The root is watched only
 * once a trace is loaded: the watch's first report is the object as it was
 * read, which changes nothing, and a later version is one refetch.
 */
export function useTrace(target: TraceTarget | null, options: TraceOptions = {}): UseTraceResult {
  const fetcher = options.fetcher ?? defaultTraceFetcher();
  const targetKey = target === null ? null : refId({ ...target, namespace: target.namespace ?? '' });
  // What the effects read: the latest `target` and `options` without depending on their identity.
  const latest = useRef({ target, options });
  latest.current = { target, options };
  const [revision, setRevision] = useState(0);
  const [state, setState] = useState<UseTraceState>(() =>
    target === null
      ? { status: 'idle' }
      : fetcher === undefined
        ? { status: 'unavailable', target, message: UNAVAILABLE_MESSAGE }
        : { status: 'loading', target }
  );
  const [loading, setLoading] = useState(() => target !== null && fetcher !== undefined);
  const resourceVersion = useRef<string | undefined>(undefined);
  const currentRun = useRef(0);

  useEffect(() => {
    const { target, options } = latest.current;
    if (target === null) {
      setLoading(false);
      setState({ status: 'idle' });
      return;
    }
    if (fetcher === undefined) {
      setLoading(false);
      setState({ status: 'unavailable', target, message: UNAVAILABLE_MESSAGE });
      return;
    }
    const run = ++currentRun.current;
    const versionAtStart = resourceVersion.current;
    let cancelled = false;
    setLoading(true);
    // A trace of another target is never shown under this one's name.
    setState((previous) => (isTarget(previous, target) ? previous : { status: 'loading', target }));
    void fetchTrace(fetcher, target, { now: options.now, stuckThresholdMs: options.stuckThresholdMs }).then(
      (result) => {
        if (cancelled || run !== currentRun.current) {
          return;
        }
        if (result.kind === 'trace') {
          // The version read is the reference for the watch, unless the watch
          // reported a newer one meanwhile: that report already asked for the
          // next read, and this one must not make it look new again.
          if (resourceVersion.current === versionAtStart) {
            resourceVersion.current = result.resourceVersion;
          }
          setState({ status: 'loaded', target, tree: result.tree, trace: result.trace });
        } else if (result.kind === 'not-found') {
          setState({ status: 'not-found', target });
        } else {
          setState({ status: 'error', target, message: result.message });
        }
        setLoading(false);
      },
      (error: unknown) => {
        if (cancelled || run !== currentRun.current) {
          return;
        }
        setState({ status: 'error', target, message: describeError(undefined, error) });
        setLoading(false);
      }
    );
    return () => {
      cancelled = true;
    };
  }, [fetcher, targetKey, revision, options.stuckThresholdMs]);

  const watching = state.status === 'loaded';
  useEffect(() => {
    const { target, options } = latest.current;
    if (!watching || fetcher === undefined || options.watch === false || target === null) {
      return;
    }
    let cancelled = false;
    let stop: (() => void) | undefined;
    const started = fetcher.watch(target, (version) => {
      if (version !== undefined && version !== resourceVersion.current) {
        resourceVersion.current = version;
        setRevision((previous) => previous + 1);
      }
    });
    void Promise.resolve(started).then((end) => {
      if (cancelled) {
        end();
      } else {
        stop = end;
      }
    });
    return () => {
      cancelled = true;
      stop?.();
    };
  }, [fetcher, targetKey, watching]);

  const refresh = useCallback(() => setRevision((previous) => previous + 1), []);

  return { ...state, loading, refresh };
}

/** The message of the `'unavailable'` state. */
export const UNAVAILABLE_MESSAGE = 'Headlamp is not running: the cluster cannot be reached from here.';

/** Whether `state` describes `target`, by its id. */
function isTarget(state: UseTraceState, target: TraceTarget): boolean {
  return 'target' in state && refId({ ...state.target, namespace: state.target.namespace ?? '' }) === refId({ ...target, namespace: target.namespace ?? '' });
}

let defaultFetcherCache: { fetcher: TraceFetcher | undefined } | undefined;

/**
 * The fetcher of Headlamp's `ApiProxy`, read once from the `pluginLib` the
 * plugin runs with; `undefined` anywhere else, where `useTrace` reports
 * `'unavailable'`.
 */
export function defaultTraceFetcher(): TraceFetcher | undefined {
  if (defaultFetcherCache === undefined) {
    const proxy = (globalThis as { pluginLib?: { ApiProxy?: HeadlampApiProxy } }).pluginLib?.ApiProxy;
    defaultFetcherCache = { fetcher: proxy === undefined ? undefined : headlampTraceFetcher(proxy) };
  }
  return defaultFetcherCache.fetcher;
}
