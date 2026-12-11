import { buildTrace, nodeId } from '../trace/build';
import { splitApiVersion } from '../trace/discover';
import { rollup, type TraceRollup } from '../trace/rollup';
import type { K8sEvent, K8sObject } from '../trace/types';
import { describeError, httpStatus, type ClusterReader } from './headlamp';

/**
 * Loads what the trace page shows for one composite resource, through a
 * `ClusterReader` (Headlamp's `ApiProxy` in the plugin, a fake in tests).
 *
 * Nothing that could not be read is dropped: a kind the user may not list is
 * reported as not readable, through `unreadableIds`, rather than as missing,
 * and each failure becomes a notice next to the trace.
 */

/** The composite resource a trace route names. */
export interface TraceTarget {
  group: string;
  version: string;
  kind: string;
  namespace: string;
  name: string;
}

/** What loading a trace ended in. */
export type LoadedTrace =
  | { state: 'trace'; trace: TraceRollup; notices: string[] }
  /** The API answered 404 for the composite resource itself. */
  | { state: 'not-found'; target: TraceTarget }
  /** The composite resource could not be read, or loading failed otherwise. */
  | { state: 'error'; target: TraceTarget; message: string };

/**
 * The route parameters of the trace route, when they all name a resource;
 * `null` otherwise.
 */
export function traceTarget(params: Record<string, string> | undefined): TraceTarget | null {
  const group = params?.group ?? '';
  const version = params?.version ?? '';
  const kind = params?.kind ?? '';
  const namespace = params?.namespace ?? '';
  const name = params?.name ?? '';
  const segments = [group, version, kind, namespace, name];
  return segments.every((segment) => segment !== '') ? { group, version, kind, namespace, name } : null;
}

/**
 * Loads the trace of one composite resource.
 *
 * The composite is read first. Then every kind its trace references is listed
 * once, in the composite's namespace and, when that fails, cluster-wide, so
 * that a cluster-scoped kind is found too: composed resources
 * (`spec.crossplane.resourceRefs`) and owned objects (`metadata.ownerReferences`)
 * of those kinds are in the result, down to the resource that is not Ready.
 * The kinds referenced by the objects found are listed as well. A kind that
 * could not be listed at all marks each reference to it as not readable.
 *
 * Events are listed in the composite's namespace.
 */
export async function loadTrace(reader: ClusterReader, target: TraceTarget): Promise<LoadedTrace> {
  let root: K8sObject;
  try {
    root = await reader.get(target.group, target.version, target.kind, target.namespace, target.name);
  } catch (error) {
    if (httpStatus(error) === 404) {
      return { state: 'not-found', target };
    }
    return {
      state: 'error',
      target,
      message: `Could not read ${target.kind} ${target.name} in namespace ${target.namespace}: ${describeError(error)}`,
    };
  }

  const objects: K8sObject[] = [root];
  const notices: string[] = [];
  const listed = new Set<string>();
  const unreadableKinds = new Set<string>();
  const unreadableIds = new Set<string>();

  // Kinds to list, found in the references of the objects listed so far.
  let frontier: K8sObject[] = [root];
  while (frontier.length > 0) {
    const kinds = new Map<string, { group: string; version: string; kind: string }>();
    for (const object of frontier) {
      for (const ref of object.spec?.crossplane?.resourceRefs ?? []) {
        const key = `${ref.apiVersion}/${ref.kind}`;
        if (!listed.has(key)) {
          const { group, version } = splitApiVersion(ref.apiVersion);
          kinds.set(key, { group, version, kind: ref.kind });
        }
      }
    }

    frontier = [];
    for (const [key, { group, version, kind }] of kinds) {
      listed.add(key);
      try {
        const found = await listNear(reader, group, version, kind, root.metadata.namespace);
        objects.push(...found);
        frontier.push(...found);
      } catch (error) {
        unreadableKinds.add(key);
        notices.push(`Could not list ${kind} (${key}): ${describeError(error)}`);
      }
    }
  }

  for (const object of objects) {
    const namespace = object.metadata.namespace ?? '';
    for (const ref of object.spec?.crossplane?.resourceRefs ?? []) {
      if (unreadableKinds.has(`${ref.apiVersion}/${ref.kind}`)) {
        unreadableIds.add(nodeId(ref.apiVersion, ref.kind, ref.namespace ?? namespace, ref.name));
      }
    }
  }

  let events: K8sEvent[] = [];
  try {
    events = (await reader.list('', 'v1', 'Event', root.metadata.namespace)) as K8sEvent[];
  } catch (error) {
    notices.push(`Could not list events: ${describeError(error)}`);
  }

  return {
    state: 'trace',
    trace: rollup(buildTrace(root, objects, events, unreadableIds)),
    notices,
  };
}

/** Lists a kind in `namespace` when it is namespaced there, and cluster-wide otherwise. */
async function listNear(
  reader: ClusterReader,
  group: string,
  version: string,
  kind: string,
  namespace: string | undefined
): Promise<K8sObject[]> {
  if (namespace === undefined) {
    return reader.list(group, version, kind);
  }
  try {
    return await reader.list(group, version, kind, namespace);
  } catch {
    // A cluster-scoped kind has no namespaced list; the error of the wider
    // request is the one reported when that fails too.
    return reader.list(group, version, kind);
  }
}
