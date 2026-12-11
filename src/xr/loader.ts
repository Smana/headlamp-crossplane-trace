import { nodeId } from '../trace/build';
import { discoverCompositeKinds, splitApiVersion } from '../trace/discover';
import type { K8sEvent, K8sObject } from '../trace/types';
import { describeError } from './headlamp';
import type { ClusterReader } from './headlamp';

/**
 * Loads what the composite resource list needs from the cluster, through a
 * `ClusterReader` (Headlamp's `ApiProxy` in the plugin, a fake in tests).
 *
 * Nothing that could not be read is dropped: each failure becomes a notice,
 * and a composed resource whose kind the user may not list is reported as not
 * readable rather than as missing.
 */

/** Everything the list shows, loaded once. */
export interface ClusterSnapshot {
  /** The composite resources, one row each. */
  composites: K8sObject[];
  /** The composites and every composed resource that could be listed. */
  objects: K8sObject[];
  events: K8sEvent[];
  /** Ids of composed resources whose kind could not be listed (RBAC or otherwise). */
  unreadableIds: Set<string>;
  /** What could not be loaded, in the order it was found. */
  notices: string[];
}

/** The definition kind the composite kinds are discovered from. */
export const XRD = { group: 'apiextensions.k8s.io', version: 'v1', kind: 'CompositeResourceDefinition' } as const;

/** Loads the snapshot: composite kinds from their definitions, the composites, the kinds they reference, and events. */
export async function loadSnapshot(reader: ClusterReader): Promise<ClusterSnapshot> {
  let xrds: K8sObject[];
  try {
    xrds = await reader.list(XRD.group, XRD.version, XRD.kind);
  } catch (error) {
    return emptySnapshot(`Could not list CompositeResourceDefinitions: ${describeError(error)}`);
  }

  const snapshot: ClusterSnapshot = { composites: [], objects: [], events: [], unreadableIds: new Set(), notices: [] };
  const composites: K8sObject[] = [];
  for (const kind of discoverCompositeKinds(xrds)) {
    const { group, version } = splitApiVersion(kind.apiVersion);
    try {
      composites.push(...(await reader.list(group, version, kind.kind)));
    } catch (error) {
      snapshot.notices.push(`Could not list ${kind.kind} (${kind.apiVersion}): ${describeError(error)}`);
    }
  }
  snapshot.composites = composites;
  snapshot.objects = [...composites];

  // One request per referenced kind, cluster-wide: the kind is shared by all
  // composites, and a composed resource is looked up in its composite's namespace.
  const kinds = new Set<string>();
  for (const composite of composites) {
    for (const ref of composite.spec?.crossplane?.resourceRefs ?? []) {
      kinds.add(`${ref.apiVersion}/${ref.kind}`);
    }
  }
  for (const key of kinds) {
    // `group/version/kind`: the kind is everything after the last slash.
    const apiVersion = key.slice(0, key.lastIndexOf('/'));
    const kind = key.slice(key.lastIndexOf('/') + 1);
    const { group, version } = splitApiVersion(apiVersion);
    try {
      snapshot.objects.push(...(await reader.list(group, version, kind)));
    } catch (error) {
      snapshot.notices.push(`Could not list ${kind} (${apiVersion}): ${describeError(error)}`);
      for (const composite of composites) {
        for (const ref of composite.spec?.crossplane?.resourceRefs ?? []) {
          if (ref.apiVersion === apiVersion && ref.kind === kind) {
            snapshot.unreadableIds.add(
              nodeId(apiVersion, kind, ref.namespace ?? composite.metadata.namespace ?? '', ref.name)
            );
          }
        }
      }
    }
  }

  try {
    snapshot.events = (await reader.list('', 'v1', 'Event')) as K8sEvent[];
  } catch (error) {
    snapshot.notices.push(`Could not list events: ${describeError(error)}`);
  }

  return snapshot;
}

function emptySnapshot(notice: string): ClusterSnapshot {
  return { composites: [], objects: [], events: [], unreadableIds: new Set(), notices: [notice] };
}
