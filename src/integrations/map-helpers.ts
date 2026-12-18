import type { GraphEdge, GraphNode, GraphNodeStatus } from '@kinvolk/headlamp-plugin/lib/components/resourceMap/graph/graphModel';
import { statusRank, type NodeStatus as ModelStatus } from '../trace/status';
import type { NodeStatus } from '../trace/rollup';
import { statusColors } from '../ui/theme';
import type { CrossplaneGraphNodeData } from './map';

/**
 * Pure helpers of the map source (`./map.ts`): the status an edge carries, the
 * graph cut down to its failing paths, and the summary the glance shows.
 *
 * They take Headlamp's `GraphNode` and `GraphEdge` types and read nothing but
 * what the map source put on them (`CrossplaneGraphNodeData`), so they import
 * the SDK for its types alone and call nothing of it. Nothing is mutated.
 */

/** The statuses an edge can carry, worst first: the rolled-up statuses of `src/trace/rollup.ts`, `missing` > `not-readable` > `failing` > `unknown` > `ready`. */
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

/** The trace's description of a node, as the map source put it in `GraphNode.data`. */
export interface CrossplaneMapNodeData extends CrossplaneGraphNodeData {
  /** The rolled-up v0.1 status `buildMapGraph` gave the node. */
  status: NodeStatus;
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

/** The trace's data of a node, when the node carries any: a node without it, as a Headlamp one of another source, reads as unknown. */
export function nodeData(node: GraphNode): CrossplaneMapNodeData | undefined {
  const data: unknown = node.data;
  if (typeof data !== 'object' || data === null) {
    return undefined;
  }
  const { status, nodeStatus } = data as Partial<Record<keyof CrossplaneMapNodeData, unknown>>;
  // The two strings are what the map source writes; nothing here copies a Headlamp shape.
  return typeof status === 'string' && typeof nodeStatus === 'string' ? (data as CrossplaneMapNodeData) : undefined;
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
  const targetStatus = sourceData === undefined ? targetData?.status ?? 'unknown' : (targetData?.status ?? 'unknown');
  const status = worstEdgeStatus(sourceStatus, targetStatus);
  const modelStatuses = [sourceData?.nodeStatus, targetData?.nodeStatus].filter(
    (candidate): candidate is ModelStatus => candidate !== undefined
  );
  const nodeStatus = modelStatuses.length === 0 ? LEGACY_MODEL_STATUS[status] : modelStatuses.reduce(statusRank);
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

/** The edges of a graph, each carrying the data of the two nodes it connects. Pure: the edges are not mutated. */
export function statusEdges(nodes: readonly GraphNode[], edges: readonly GraphEdge[]): GraphEdge[] {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  return edges.map((edge) => {
    const source = byId.get(edge.source);
    const target = byId.get(edge.target);
    return { ...edge, data: { ...(edge.data ?? {}), ...(source && target ? edgeData(source, target) : UNKNOWN_EDGE_DATA) } };
  });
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
export function rootCauseSummary(data: CrossplaneMapNodeData | undefined): string | undefined {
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
