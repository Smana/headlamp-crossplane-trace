import { createElement, useEffect, useState, type ReactNode } from 'react';
import type { GraphEdge, GraphNode, GraphNodeStatus } from '@kinvolk/headlamp-plugin/lib/components/resourceMap/graph/graphModel';
import type { MapSource } from '../headlamp-ext.d';
import { hasRegisterMapSource, type HeadlampRegistry } from '../headlamp/capabilities';
import { buildTrace, nodeId } from '../trace/build';
import { rollup, type NodeStatus, type RolledUpNode } from '../trace/rollup';
import type { NodeStatus as ModelStatus } from '../trace/status';
import type { K8sObject } from '../trace/types';
import { headlampClusterReader, SIDEBAR_ICON_DATA, type HeadlampApiProxy, type HeadlampPluginLib } from '../xr/headlamp';
import { loadSnapshot, type ClusterSnapshot } from '../xr/loader';
import { buildMapGraph, type CrossplaneMapNode } from '../map/source';

/**
 * The map source Headlamp's map draws: `{ id, label, icon, useData }`, the
 * shape of the SDK's `GraphSource` that `GraphSources.tsx` loads.
 *
 * `src/map/source.ts` keeps the v0.1 source, `{ name, load }`, which Headlamp
 * skips silently, and the pure `buildMapGraph` that `src/map/overview.tsx` and
 * the stories read. This module reuses `buildMapGraph` for the nodes and the
 * edges, and adds what Headlamp's map needs of a node: its `kubeObject`, the
 * cluster object as the API returned it, so that clicking the node opens
 * Headlamp's resource drawer, and a `status` for the map's badge, from the
 * rolled-up status of `src/trace/rollup.ts`.
 */

/** The SDK's registry module: the `registerMapSource` the source is registered through. */
type RegistryModule = typeof import('@kinvolk/headlamp-plugin/lib/plugin/registry');

/** The id Headlamp knows the source by. */
export const MAP_SOURCE_ID = 'crossplane';

/** The label Headlamp's map lists the source under. */
export const MAP_SOURCE_LABEL = 'Crossplane';

/**
 * The status of a map node, for the map's badge: Headlamp's `GraphNodeStatus`
 * mapped from the rolled-up status of `src/trace/rollup.ts`. Headlamp's own
 * sources derive theirs from the object's replicas or phase, which says
 * nothing about a Crossplane resource, so the node states it instead.
 */
export function graphNodeStatus(status: NodeStatus): GraphNodeStatus {
  if (status === 'ready') {
    return 'success';
  }
  return status === 'unknown' ? 'warning' : 'error';
}

/** What a node carries in Headlamp's `GraphNode.data`: the trace's description of the object, with the nine-state status beside the v0.1 one. */
export interface CrossplaneGraphNodeData extends CrossplaneMapNode {
  /** The nine-state status of `src/trace/status.ts`, rolled up from the object and its children. */
  nodeStatus: ModelStatus;
  /** Whether that status describes an older spec than the object's. */
  stale: boolean;
}

/** What the source's `useData` resolves to once loaded. */
export interface CrossplaneMapGraph {
  nodes: GraphNode[];
  edges: GraphEdge[];
}

const EMPTY_GRAPH: CrossplaneMapGraph = { nodes: [], edges: [] };

/**
 * The graph of a loader snapshot, in Headlamp's `GraphNode` and `GraphEdge`.
 *
 * The nodes and the edges are those of `buildMapGraph`; each node additionally
 * carries its `kubeObject`, the object of the snapshot the node was traced
 * from, and its status. A reference whose object is absent, missing or not
 * readable, is a node without a `kubeObject`, as it has none to open.
 *
 * Pure: the snapshot is not mutated.
 */
export function crossplaneMapGraph(snapshot: ClusterSnapshot): CrossplaneMapGraph {
  const rollups = snapshot.composites.map((composite) =>
    rollup(buildTrace(composite, snapshot.objects, snapshot.events, snapshot.unreadableIds))
  );
  const { nodes, edges } = buildMapGraph(rollups);
  const objects = new Map(
    snapshot.objects.map((object) => [nodeId(object.apiVersion, object.kind, object.metadata.namespace ?? '', object.metadata.name), object])
  );
  // The first tree to reach a node describes it, as in `buildMapGraph`.
  const rolledUp = new Map<string, RolledUpNode>();
  for (const { root } of rollups) {
    collectRolledUp(root, rolledUp);
  }
  return {
    nodes: nodes.map((node) => graphNode(node, objects.get(node.id), rolledUp.get(node.id))),
    edges,
  };
}

/** Collects `node` and its descendants by id, keeping the first of an id. */
function collectRolledUp(node: RolledUpNode, into: Map<string, RolledUpNode>): void {
  if (into.has(node.id)) {
    return;
  }
  into.set(node.id, node);
  for (const child of node.children) {
    collectRolledUp(child, into);
  }
}

/**
 * One traced object as Headlamp's map draws it. `rolledUp` is the node of the
 * rollup `buildMapGraph` took this node from; it is always found, since both
 * read the same trees.
 */
function graphNode(node: CrossplaneMapNode, object: K8sObject | undefined, rolledUp: RolledUpNode | undefined): GraphNode {
  if (!rolledUp) {
    throw new Error(`No rolled-up node for ${node.id}`);
  }
  const data: CrossplaneGraphNodeData = { ...node, nodeStatus: rolledUp.nodeStatus, stale: rolledUp.stale };
  return {
    id: node.id,
    label: node.name,
    subtitle: node.kind,
    status: graphNodeStatus(node.status),
    ...(object ? { kubeObject: headlampKubeObject(object) } : {}),
    data,
  };
}

/**
 * The cluster object as Headlamp's map reads it in `GraphNode.kubeObject`.
 *
 * The SDK types that field as its `KubeObject` class, whose instances only
 * Headlamp's own modules create, and Headlamp's plugin library does not export
 * the class for a plugin to construct. Everything the map reads of it, the
 * details drawer (`KubeObjectDetails`: `kind` and `metadata`, with the details
 * of the current cluster), the node's icon, the namespace filter and the
 * grouping, is the object's own `kind`, `apiVersion` and `metadata`, which the
 * API's object carries as it is. The cast is here, once, for that reason.
 */
function headlampKubeObject(object: K8sObject): GraphNode['kubeObject'] {
  return object as unknown as GraphNode['kubeObject'];
}

/** The source's icon: the CNCF Crossplane logo the sidebar entry shows, drawn from the same bundled paths, so nothing is fetched for it. */
function mapSourceIcon(): ReactNode {
  return createElement('svg', {
    viewBox: `0 0 ${SIDEBAR_ICON_DATA.width} ${SIDEBAR_ICON_DATA.height}`,
    width: '100%',
    height: '100%',
    dangerouslySetInnerHTML: { __html: SIDEBAR_ICON_DATA.body },
  });
}

/** Loads what the map draws, through Headlamp's `ApiProxy`. */
export function loadCrossplaneMapSnapshot(proxy: HeadlampApiProxy): Promise<ClusterSnapshot> {
  return loadSnapshot(headlampClusterReader(proxy));
}

/**
 * The data of the source, as a hook for Headlamp's `GraphSource.useData`:
 * `null` until the cluster has answered, then the graph. Headlamp's map has
 * no surface for the loader's notices; a kind that could not be listed stays
 * on the map as a not readable node, as in the composite resource list, and a
 * load that fails as a whole gives an empty graph rather than an error.
 */
function useCrossplaneMapGraph(load: () => Promise<ClusterSnapshot>): CrossplaneMapGraph | null {
  const [graph, setGraph] = useState<CrossplaneMapGraph | null>(null);
  useEffect(() => {
    let cancelled = false;
    load().then(
      (snapshot) => {
        if (!cancelled) {
          setGraph(crossplaneMapGraph(snapshot));
        }
      },
      () => {
        if (!cancelled) {
          setGraph(EMPTY_GRAPH);
        }
      }
    );
    return () => {
      cancelled = true;
    };
  }, [load]);
  return graph;
}

/** The members of Headlamp's plugin library the map source registers through, by the SDK's own types. */
type MapSourceLibrary = Pick<HeadlampPluginLib, 'ApiProxy'> & Pick<RegistryModule, 'registerMapSource'>;

/**
 * Creates the map source: `{ id, label, icon, useData }`, the shape Headlamp's
 * map loads. The graph is loaded when the map calls `useData`, and once: the
 * source keeps the same `load` for every call.
 */
export function createCrossplaneMapSource(lib: Pick<HeadlampPluginLib, 'ApiProxy'>): MapSource {
  const load = () => loadCrossplaneMapSnapshot(lib.ApiProxy);
  return {
    id: MAP_SOURCE_ID,
    label: MAP_SOURCE_LABEL,
    icon: mapSourceIcon(),
    useData() {
      return useCrossplaneMapGraph(load);
    },
  };
}

/**
 * Registers the map source with Headlamp's `registerMapSource`, and returns
 * it. A Headlamp whose library has no `registerMapSource` (checked with
 * `hasRegisterMapSource`, as every registration of this plugin is) or no
 * `ApiProxy.request` registers nothing, and `null` is returned: the plugin's
 * pages still work, and nothing throws.
 */
export function registerCrossplaneMapSource(registry: HeadlampRegistry): MapSource | null {
  if (!hasRegisterMapSource(registry)) {
    return null;
  }
  // Narrows the type: `hasRegisterMapSource` has already answered `false` for anything but an object.
  if (typeof registry !== 'object' || registry === null) {
    return null;
  }
  // Both members are read as the SDK declares them, and checked before use.
  const { registerMapSource, ApiProxy } = registry as MapSourceLibrary;
  if (typeof registerMapSource !== 'function' || typeof ApiProxy?.request !== 'function') {
    return null;
  }
  const source = createCrossplaneMapSource({ ApiProxy });
  registerMapSource(source);
  return source;
}
