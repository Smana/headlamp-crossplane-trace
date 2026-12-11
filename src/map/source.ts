import { buildTrace } from '../trace/build';
import { rollup, type ConditionStatus, type NodeStatus, type RolledUpNode, type TraceRollup } from '../trace/rollup';
import type { TraceNodePresence } from '../trace/types';
import { headlampClusterReader, type HeadlampApiProxy, type HeadlampPluginLib } from '../xr/headlamp';
import { loadSnapshot, type ClusterSnapshot } from '../xr/loader';

/**
 * Headlamp's Map source for Crossplane v2 composite resources.
 *
 * `buildMapGraph` turns rolled-up traces into the graph the map draws: one
 * node per traced object, one directed edge per composed or owned child link,
 * with each node's status. It is pure, like everything in `src/trace/`.
 *
 * `createCrossplaneMapSource` is the source registered with Headlamp: it loads
 * the composite resources and their composed resources through Headlamp's
 * `ApiProxy`, traces each composite with `buildTrace` and `rollup`, and hands
 * the graph to the map. Nothing is specific to one Crossplane installation:
 * the composite kinds come from the cluster's own definitions.
 */

/** One traced object on the map. */
export interface CrossplaneMapNode {
  /** `apiVersion/kind/namespace/name`. */
  id: string;
  apiVersion: string;
  kind: string;
  name: string;
  /** Empty string for cluster-scoped resources. */
  namespace: string;
  /** The rolled-up status: the object's own when it is failing, missing or not readable, else its first child's that is. */
  status: NodeStatus;
  /** The status of the object itself, ignoring its children. */
  ownStatus: NodeStatus;
  /** The `Ready` condition's status, when the object has one. */
  ready?: ConditionStatus;
  /** The `Synced` condition's status, when the object has one. */
  synced?: ConditionStatus;
  /** Why the object is not ready, when known. */
  reason?: string;
  message?: string;
  presence: TraceNodePresence;
}

/** A directed link from a composite resource to a composed or owned child. */
export interface CrossplaneMapEdge {
  /** `<source id>-><target id>`. */
  id: string;
  /** The parent node's id. */
  source: string;
  /** The child node's id. */
  target: string;
}

/** What the map draws: the traced objects and the links between them. */
export interface CrossplaneMapGraph {
  nodes: CrossplaneMapNode[];
  edges: CrossplaneMapEdge[];
}

/** The edge from `source` to `target`. */
export function mapEdgeId(source: string, target: string): string {
  return `${source}->${target}`;
}

/**
 * Builds the map graph of one or more rolled-up traces.
 *
 * Nodes come in the traces' order, each followed depth-first by its children
 * in trace order, so the same rollups always give the same graph. A node id
 * that appears in more than one tree is one node on the map, described by the
 * first tree that reaches it; each parent still gets its edge to it, so the
 * map shows that both lead there. A missing or not readable reference is a
 * node like any other, with the edge from the composite that refers to it.
 *
 * Pure: the rollups are not mutated.
 */
export function buildMapGraph(rollups: readonly TraceRollup[]): CrossplaneMapGraph {
  const nodes: CrossplaneMapNode[] = [];
  const edges: CrossplaneMapEdge[] = [];
  const nodeIds = new Set<string>();
  const edgeIds = new Set<string>();

  function addEdge(parent: RolledUpNode, child: RolledUpNode) {
    const id = mapEdgeId(parent.id, child.id);
    if (!edgeIds.has(id)) {
      edgeIds.add(id);
      edges.push({ id, source: parent.id, target: child.id });
    }
  }

  function visit(node: RolledUpNode, parent: RolledUpNode | undefined) {
    if (parent) {
      addEdge(parent, node);
    }
    if (nodeIds.has(node.id)) {
      return;
    }
    nodeIds.add(node.id);
    nodes.push({
      id: node.id,
      apiVersion: node.apiVersion,
      kind: node.kind,
      name: node.name,
      namespace: node.namespace,
      status: node.status,
      ownStatus: node.ownStatus,
      ...(node.ready === undefined ? {} : { ready: node.ready }),
      ...(node.synced === undefined ? {} : { synced: node.synced }),
      ...(node.reason === undefined ? {} : { reason: node.reason }),
      ...(node.message === undefined ? {} : { message: node.message }),
      presence: node.presence,
    });
    for (const child of node.children) {
      visit(child, node);
    }
  }

  for (const { root } of rollups) {
    visit(root, undefined);
  }
  return { nodes, edges };
}

/** A graph loaded from the cluster, with what could not be loaded. */
export interface CrossplaneMapSnapshot {
  graph: CrossplaneMapGraph;
  /** The kinds and events that could not be listed, in the order they were found. */
  notices: string[];
}

/** Traces every composite resource of a loader snapshot and builds the map graph of all the traces. */
export function mapSnapshot(snapshot: ClusterSnapshot): CrossplaneMapSnapshot {
  const rollups = snapshot.composites.map((composite) =>
    rollup(buildTrace(composite, snapshot.objects, snapshot.events, snapshot.unreadableIds))
  );
  return { graph: buildMapGraph(rollups), notices: [...snapshot.notices] };
}

/** The map source registered with Headlamp. */
export interface CrossplaneMapSource {
  /** The name Headlamp's map shows the source under. */
  readonly name: string;
  /** Lists the composite resources and what they reference, and resolves to the map graph and the load notices. */
  load(): Promise<CrossplaneMapSnapshot>;
}

/** The name of the map source. */
export const MAP_SOURCE_NAME = 'Crossplane';

/** The members of Headlamp's plugin library the map source uses. */
export interface CrossplaneMapLib {
  /** Headlamp's `registerMapSource`, in Headlamp versions that offer it. */
  registerMapSource?(source: CrossplaneMapSource): void;
  ApiProxy?: HeadlampApiProxy;
}

/**
 * Creates the map source: it loads the graph through Headlamp's `ApiProxy`
 * when the map asks for it. Anything it cannot list is reported in the
 * snapshot's `notices`; a composed resource whose kind cannot be listed stays
 * on the map as not readable.
 */
export function createCrossplaneMapSource(lib: Pick<HeadlampPluginLib, 'ApiProxy'>): CrossplaneMapSource {
  const reader = headlampClusterReader(lib.ApiProxy);
  return {
    name: MAP_SOURCE_NAME,
    load: async () => mapSnapshot(await loadSnapshot(reader)),
  };
}

/**
 * Registers the map source with Headlamp's `registerMapSource`, and returns
 * it. Outside Headlamp, or in a Headlamp whose plugin library has no
 * `registerMapSource`, nothing is registered and `null` is returned.
 *
 * `lib` is Headlamp's plugin library; it defaults to `globalThis.pluginLib`,
 * where Headlamp exposes it to a plugin.
 */
export function registerCrossplaneMapSource(
  lib: CrossplaneMapLib | undefined = (globalThis as { pluginLib?: CrossplaneMapLib }).pluginLib
): CrossplaneMapSource | null {
  if (typeof lib?.registerMapSource !== 'function' || typeof lib.ApiProxy?.request !== 'function') {
    return null;
  }
  const source = createCrossplaneMapSource({ ApiProxy: lib.ApiProxy });
  lib.registerMapSource(source);
  return source;
}
