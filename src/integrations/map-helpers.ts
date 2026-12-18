import type { GraphEdge, GraphNode, GraphNodeStatus } from '@kinvolk/headlamp-plugin/lib/components/resourceMap/graph/graphModel';
import type { IconDefinition } from '@kinvolk/headlamp-plugin/lib/components/resourceMap/graphViewSlice';
import type { K8sObject } from '../trace/types';
import { worstStatus, type NodeStatus as ModelStatus } from '../trace/status';
import type { NodeStatus, RootCause } from '../trace/rollup';
import { statusColors } from '../ui/theme';
import type { CrossplaneMapNode } from '../map/source';
import type { ClusterSnapshot } from '../xr/loader';

/**
 * Pure helpers of the map source (`./map.ts`): the data a node carries, the
 * status an edge carries, the graph cut down to its failing paths, the
 * summary the glance shows and the kinds of a snapshot that get the plugin's
 * icon.
 *
 * They take Headlamp's `GraphNode`, `GraphEdge` and `IconDefinition` types and
 * read nothing but what the map source put on them, so they import the SDK
 * for its types alone and call nothing of it, no React included. Nothing is
 * mutated, and no cluster is read.
 */

/** What a node carries in Headlamp's `GraphNode.data`: the trace's description of the object, with the nine-state status beside the v0.1 one. */
export interface CrossplaneGraphNodeData extends CrossplaneMapNode {
  /** The nine-state status of `src/trace/status.ts`, rolled up from the object and its children. */
  nodeStatus: ModelStatus;
  /** Whether that status describes an older spec than the object's. */
  stale: boolean;
  /**
   * The deepest node of this one's subtree that needs the user's attention,
   * when something below or at it does; absent otherwise. The glance reads
   * its one-line summary.
   */
  rootCause?: RootCause;
}

/** The statuses an edge can carry, worst first: the rolled-up statuses of `src/trace/rollup.ts`. */
export const EDGE_STATUSES_WORST_FIRST: readonly NodeStatus[] = ['missing', 'not-readable', 'failing', 'unknown', 'ready'];

/** What the map source puts in `GraphEdge.data`: the status of the edge, for whatever draws the graph. */
export interface CrossplaneGraphEdgeData extends Record<string, unknown> {
  /** The worst status of the two nodes the edge connects. */
  status: NodeStatus;
  /** The rolled-up status of the source node. */
  sourceStatus: NodeStatus;
  /** The rolled-up status of the target node. */
  targetStatus: NodeStatus;
  /** The worst nine-state status of the two nodes, as `src/trace/status.ts` names it. */
  nodeStatus: ModelStatus;
  /** Whether the edge leads to a node that is failing, missing or not readable. */
  failing: boolean;
  /** The stroke a drawing of the edge takes: the accent colour of `status` in the plugin's palette. */
  color: string;
  /** The width of the stroke, in pixels: thicker on a failing path. */
  strokeWidth: number;
  /** Whether the edge is dashed: one that leads to an object that is absent or cannot be read. */
  dashed: boolean;
}

/** The part of a map graph the helpers read. */
export interface CrossplaneMapGraphLike {
  nodes: GraphNode[];
  edges: GraphEdge[];
}

/** How bad a status is: 0 for the worst. Lower is worse. */
function edgeStatusRank(status: NodeStatus): number {
  return EDGE_STATUSES_WORST_FIRST.indexOf(status);
}

/** The worse of two edge statuses; the first when they are equal. */
export function worstEdgeStatus(left: NodeStatus, right: NodeStatus): NodeStatus {
  return edgeStatusRank(right) < edgeStatusRank(left) ? right : left;
}

/** Whether a status is one the user has to act on: failing, missing or not readable. */
export function isFailingEdgeStatus(status: NodeStatus): boolean {
  return status === 'failing' || status === 'missing' || status === 'not-readable';
}

/** The stroke colour of an edge status: the accent of the plugin's status palette (`src/ui/theme.ts`). */
export function edgeColor(status: NodeStatus): string {
  return statusColors[status].accent;
}

/** The map badge of an edge: `error` on failing, missing and not-readable paths, `warning` on an unknown one, `success` on a healthy one. */
export function edgeGraphNodeStatus(status: NodeStatus): GraphNodeStatus {
  return isFailingEdgeStatus(status) ? 'error' : status === 'unknown' ? 'warning' : 'success';
}

/** Whether `value` is the data the map source put on a node: a node without it, as a Headlamp one of another source, is not. */
export function isCrossplaneNodeData(value: unknown): value is CrossplaneGraphNodeData {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const { status, nodeStatus } = value as Record<string, unknown>;
  return typeof status === 'string' && typeof nodeStatus === 'string';
}

/** The trace's data of a node, when the node carries any. */
export function nodeData(node: GraphNode): CrossplaneGraphNodeData | undefined {
  return isCrossplaneNodeData(node.data) ? node.data : undefined;
}

/** The model status a v0.1 status stands for, for a node whose data names no nine-state status. */
const LEGACY_MODEL_STATUS: Readonly<Record<NodeStatus, ModelStatus>> = {
  missing: 'Missing',
  'not-readable': 'Forbidden',
  failing: 'Failing',
  unknown: 'Unknown',
  ready: 'Ready',
};

/**
 * The data of the edge from `source` to `target`: the worst of the two nodes'
 * rolled-up statuses by `EDGE_STATUSES_WORST_FIRST`, the worst of their
 * nine-state statuses, and how a drawing of the edge should look for it. A
 * node without trace data counts as `unknown`.
 */
export function edgeData(source: GraphNode, target: GraphNode): CrossplaneGraphEdgeData {
  const sourceData = nodeData(source);
  const targetData = nodeData(target);
  const sourceStatus = sourceData?.status ?? 'unknown';
  const targetStatus = targetData?.status ?? 'unknown';
  const status = worstEdgeStatus(sourceStatus, targetStatus);
  // The nine-state statuses in their own worst-first order, as the trace view ranks them.
  const sourceModel = sourceData?.nodeStatus;
  const targetModel = targetData?.nodeStatus;
  const nodeStatus =
    sourceModel === undefined
      ? targetModel ?? LEGACY_MODEL_STATUS[status]
      : targetModel === undefined
        ? sourceModel
        : worstStatus(sourceModel, targetModel);
  const failing = isFailingEdgeStatus(status);
  return {
    status,
    sourceStatus,
    targetStatus,
    nodeStatus,
    failing,
    color: edgeColor(status),
    strokeWidth: failing ? 2.5 : 1.5,
    dashed: status === 'missing' || status === 'not-readable',
  };
}

/** The data of an edge whose two ends are not both nodes of the graph. */
const UNKNOWN_EDGE_DATA: CrossplaneGraphEdgeData = {
  status: 'unknown',
  sourceStatus: 'unknown',
  targetStatus: 'unknown',
  nodeStatus: 'Unknown',
  failing: false,
  color: edgeColor('unknown'),
  strokeWidth: 1.5,
  dashed: false,
};

/**
 * The edges of a graph, each carrying in `data` the worst status of the two
 * nodes it connects and how to draw it. An edge with an end that is not a
 * node of the graph carries `unknown`. Pure: the edges are not mutated.
 */
export function statusEdges(nodes: readonly GraphNode[], edges: readonly GraphEdge[]): GraphEdge[] {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  return edges.map((edge) => {
    const source = byId.get(edge.source);
    const target = byId.get(edge.target);
    return { ...edge, data: { ...(edge.data ?? {}), ...(source && target ? edgeData(source, target) : UNKNOWN_EDGE_DATA) } };
  });
}

/** The data of an edge, as `statusEdges` wrote it. */
export function edgeDataOf(edge: GraphEdge): CrossplaneGraphEdgeData {
  return edge.data as CrossplaneGraphEdgeData;
}

/**
 * The graph of the failing paths only: every node on a path from a composite
 * down to a node that is failing, missing or not readable, and the edges
 * between them. A subtree in which nothing fails is left out, so the map shows
 * what needs the user's attention and the way down to it. A composite whose
 * whole tree is healthy goes with its subtree; one that fails through its own
 * object stays, without its healthy children.
 *
 * The path of a node follows the first edge that reaches it, as `buildMapGraph`
 * lists a node reached from two composites under the first. Pure: `graph` is
 * not mutated, and the kept nodes and edges are the same objects.
 */
export function filterFailingPaths<T extends CrossplaneMapGraphLike>(graph: T): T {
  const parentOf = new Map<string, string>();
  for (const edge of graph.edges) {
    if (!parentOf.has(edge.target)) {
      parentOf.set(edge.target, edge.source);
    }
  }
  const kept = new Set<string>();
  const keepPath = (id: string) => {
    let cursor: string | undefined = id;
    while (cursor !== undefined && !kept.has(cursor)) {
      kept.add(cursor);
      cursor = parentOf.get(cursor);
    }
  };
  for (const node of graph.nodes) {
    if (isFailingEdgeStatus(nodeData(node)?.status ?? 'unknown')) {
      keepPath(node.id);
    }
  }
  return {
    ...graph,
    nodes: graph.nodes.filter((node) => kept.has(node.id)),
    edges: graph.edges.filter((edge) => kept.has(edge.source) && kept.has(edge.target)),
  };
}

/**
 * The one-line root cause of a node, for the glance: the deepest node of its
 * subtree that needs the user's attention, as the trace names it. The
 * trace's own description when the node carries one; otherwise the reason or
 * message of the node itself; `undefined` when it carries neither, as a
 * healthy node does.
 */
export function rootCauseSummary(data: CrossplaneGraphNodeData | undefined): string | undefined {
  const cause = data?.rootCause;
  if (typeof cause === 'object' && cause !== null) {
    const { kind, name, reason, message } = cause as { kind?: unknown; name?: unknown; reason?: unknown; message?: unknown };
    if (typeof kind === 'string' && typeof name === 'string') {
      const why = typeof message === 'string' ? message : typeof reason === 'string' ? reason : undefined;
      return why === undefined ? `${kind}/${name}` : `${kind}/${name}: ${why}`;
    }
  }
  if (typeof data?.message === 'string' || typeof data?.reason === 'string') {
    return data.message ?? data.reason;
  }
  return undefined;
}

/** A kind Headlamp knows an icon by: the kind, and the API group that tells kinds of the same name apart. */
export interface KindIconKey {
  kind: string;
  apiGroup: string;
}

/**
 * Whether `apiGroup` is one Crossplane serves managed resources under:
 * `crossplane.io` and `upbound.io`, or a subgroup of either, where the
 * providers' managed resource kinds live (`ec2.aws.upbound.io`,
 * `bucket.azure.crossplane.io`). The core group and the groups of the
 * workloads a composition may create (`apps`, `networking.k8s.io`) are not.
 */
export function isManagedResourceGroup(apiGroup: string): boolean {
  return ['crossplane.io', 'upbound.io'].some((group) => apiGroup === group || apiGroup.endsWith(`.${group}`));
}

/**
 * The API group and version of an object's `apiVersion`: `group/version`
 * gives both, and the core group's `v1` alone gives the empty group.
 */
export function apiGroupVersion(apiVersion: string): { group: string; version: string } {
  const slash = apiVersion.indexOf('/');
  return slash === -1
    ? { group: '', version: apiVersion }
    : { group: apiVersion.slice(0, slash), version: apiVersion.slice(slash + 1) };
}

/**
 * The Crossplane kinds a snapshot discovered, for the icons of the map: every
 * composite kind, which the loader read from the cluster's own definitions,
 * and every managed resource kind among the composed resources. A composed
 * resource of another group, a `Deployment` or a `Service`, keeps the icon
 * Headlamp already has for it. Each kind is listed once, composites first.
 * Pure.
 */
export function discoveredCrossplaneKinds(snapshot: Pick<ClusterSnapshot, 'composites' | 'objects'>): KindIconKey[] {
  const keys: KindIconKey[] = [];
  const seen = new Set<string>();
  const add = (object: K8sObject) => {
    const { group } = apiGroupVersion(object.apiVersion);
    const key = `${group}/${object.kind}`;
    if (!seen.has(key)) {
      seen.add(key);
      keys.push({ kind: object.kind, apiGroup: group });
    }
  };
  for (const composite of snapshot.composites) {
    add(composite);
  }
  for (const object of snapshot.objects) {
    if (isManagedResourceGroup(apiGroupVersion(object.apiVersion).group)) {
      add(object);
    }
  }
  return keys;
}

/**
 * Gives `registerKindIcon` the Crossplane icon for every kind of `keys` it was
 * not given yet, and records those in `registered`. Headlamp's
 * `registerKindIcon(kind, definition, apiGroup)` takes one kind at a time,
 * and the composite and managed resource kinds are the cluster's own, so they
 * are registered as the map discovers them. Returns how many were registered.
 */
export function registerKindIcons(
  registerKindIcon: (kind: string, definition: IconDefinition, apiGroup?: string) => void,
  definition: IconDefinition,
  keys: readonly KindIconKey[],
  registered: Set<string> = new Set()
): number {
  let count = 0;
  for (const { kind, apiGroup } of keys) {
    const key = `${apiGroup}/${kind}`;
    if (!registered.has(key)) {
      registered.add(key);
      registerKindIcon(kind, definition, apiGroup);
      count += 1;
    }
  }
  return count;
}
