import { buildTrace, nodeId } from '../trace/build';
import { discoverCompositeKinds, splitApiVersion } from '../trace/discover';
import { rollup } from '../trace/rollup';
import type { K8sEvent, K8sObject, TraceNode } from '../trace/types';
import { describeError } from './headlamp';
import type { ClusterReader } from './headlamp';
import { compositeRow, type CompositeResourceRow } from './rows';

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

/**
 * The API group Crossplane serves `CompositeResourceDefinition`s under. It is
 * not the Kubernetes group `apiextensions.k8s.io`: that one serves
 * `CustomResourceDefinition`s and knows no such kind.
 */
export const XRD_GROUP = 'apiextensions.crossplane.io';

/** The kind the composite kinds are discovered from. */
export const XRD_KIND = 'CompositeResourceDefinition';

/**
 * The versions of `XRD_GROUP` to list the definitions from, in the order they
 * are tried: `v1`, which every Crossplane installation serves, and then `v2`,
 * for an installation that no longer serves `v1`.
 */
export const XRD_VERSIONS = ['v1', 'v2'] as const;

/**
 * Lists the `CompositeResourceDefinition`s from the first version of
 * `XRD_GROUP` that serves them. Only when a version cannot be listed is the
 * next one tried, so nothing is requested twice; when none can be listed, the
 * result holds one notice per version, in the order they were tried.
 */
async function listDefinitions(reader: ClusterReader): Promise<{ xrds: K8sObject[] } | { notices: string[] }> {
  const notices: string[] = [];
  for (const version of XRD_VERSIONS) {
    try {
      return { xrds: await reader.list(XRD_GROUP, version, XRD_KIND) };
    } catch (error) {
      notices.push(`Could not list ${XRD_KIND}s (${XRD_GROUP}/${version}): ${describeError(error)}`);
    }
  }
  return { notices };
}

/** Loads the snapshot: composite kinds from their definitions, the composites, the kinds they reference, and events. */
export async function loadSnapshot(reader: ClusterReader): Promise<ClusterSnapshot> {
  const definitions = await listDefinitions(reader);
  if ('notices' in definitions) {
    return emptySnapshot(definitions.notices);
  }
  const xrds = definitions.xrds;

  const snapshot: ClusterSnapshot = { composites: [], objects: [], events: [], unreadableIds: new Set(), notices: [] };
  const composites: K8sObject[] = [];
  const { kinds: compositeKinds, skippedLegacyCluster } = discoverCompositeKinds(xrds);
  for (const definition of skippedLegacyCluster) {
    snapshot.notices.push(`Skipped ${XRD_KIND} ${definition.name} (scope LegacyCluster${definition.kind ? `, kind ${definition.kind}` : ''}): its composites use the classic claim flow, which is not traced.`);
  }
  for (const kind of compositeKinds) {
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
  // composites, and a composed resource is looked up in the namespace of its
  // reference, or in its composite's namespace when the reference names none.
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

function emptySnapshot(notices: string[]): ClusterSnapshot {
  return { composites: [], objects: [], events: [], unreadableIds: new Set(), notices };
}

/**
 * The rows of the composite resource list: one per composite of the snapshot,
 * each from the composite's own `Ready` and `Synced` conditions.
 *
 * A composite whose own object is healthy (`Ready=True`) is `ready`, whether
 * or not the composed resources it references were fetched, and a composite
 * whose own object is failing is `failing`, with the reason and message of its
 * failing condition (or of its latest `Warning` event). One that is still
 * being created, `Ready` being `Unknown`, is `unknown`.
 *
 * Only the composite's own node is rolled up, so a row never reports a
 * composed resource as `missing` because the list did not load it. Which
 * composed resource is not ready is what the trace page and the map show.
 *
 * Pure: nothing is mutated and no React or Headlamp code is involved.
 */
export function compositeRows(snapshot: ClusterSnapshot | null): CompositeResourceRow[] {
  if (!snapshot) {
    return [];
  }
  return snapshot.composites.map((composite) => compositeRow(rollup(ownNode(composite, snapshot.events))));
}

/** The composite's own node, with the events about it and without its composed resources. */
function ownNode(composite: K8sObject, events: K8sEvent[]): TraceNode {
  // The composite is the only object in the set, so the tree is its node and a
  // placeholder per reference; only the node is kept.
  return { ...buildTrace(composite, [composite], events), children: [] };
}
