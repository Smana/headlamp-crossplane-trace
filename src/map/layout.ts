import type { CrossplaneMapEdge, CrossplaneMapGraph, CrossplaneMapNode } from './source';

/**
 * The layout of a map graph: a deterministic layered left-to-right diagram.
 * Every node sits in the column of its depth (0 on the left), parents are
 * centred on their children, and no two nodes of a column overlap. Pure: the
 * graph is read, a new layout comes out.
 */

/** The width of every node card. */
export const NODE_WIDTH = 264;
/** The horizontal gap between two columns. */
export const COLUMN_GAP = 72;
/** The vertical gap between two nodes of a column. */
export const ROW_GAP = 24;
/** The space between the graph and the edge of its canvas. */
export const CANVAS_PADDING = 8;
/** The height of a card without a failure reason. */
export const BASE_HEIGHT = 72;
/** The height the failure reason row adds to a card. */
export const REASON_ROW = 22;

/** A point of the canvas. */
export interface Point {
  x: number;
  y: number;
}

/** The box of one node card on the canvas. */
export interface LayoutNode extends Point {
  id: string;
  width: number;
  height: number;
  /** The column: the longest path from a root to the node. */
  depth: number;
}

/** An edge between the right port of its source and the left port of its target. */
export interface LayoutEdge {
  id: string;
  source: string;
  target: string;
  from: Point;
  to: Point;
}

/** The nodes and edges of a graph, placed on a canvas of `width` by `height`. */
export interface GraphLayout {
  nodes: LayoutNode[];
  edges: LayoutEdge[];
  width: number;
  height: number;
}

/** Places every node of the graph; `heightOf` gives the height of a node's card. */
export function layoutGraph(
  graph: CrossplaneMapGraph,
  heightOf: (node: CrossplaneMapNode) => number,
): GraphLayout {
  const heights = new Map(graph.nodes.map((node) => [node.id, heightOf(node)]));
  const placed = graph.nodes.filter((node) => heights.has(node.id));
  const depth = depthsOf(placed, graph.edges);
  const children = childrenOf(graph.edges, heights);

  const columns = new Map<number, CrossplaneMapNode[]>();
  for (const node of placed) {
    const column = columns.get(depth.get(node.id) ?? 0);
    if (column) {
      column.push(node);
    } else {
      columns.set(depth.get(node.id) ?? 0, [node]);
    }
  }

  // Columns are placed from the deepest to the root, so a node can be centred
  // on children that already have a position.
  const y = new Map<string, number>();
  const deepest = Math.max(-1, ...[...depth.values()]);
  for (let column = deepest; column >= 0; column--) {
    const nodes = columns.get(column) ?? [];
    const targets = nodes.map((node, index) => {
      const kids = children.get(node.id) ?? [];
      if (kids.length === 0) {
        return CANVAS_PADDING + index * (BASE_HEIGHT + ROW_GAP);
      }
      const center = kids.reduce((sum, id) => sum + (y.get(id) ?? 0) + (heights.get(id) ?? 0) / 2, 0) / kids.length;
      return center - (heights.get(node.id) ?? 0) / 2;
    });
    // Down the column: a node never sits above the one before it.
    const rows: number[] = [];
    nodes.forEach((_, index) => {
      const below = index === 0 ? CANVAS_PADDING : rows[index - 1] + (heights.get(nodes[index - 1].id) ?? 0) + ROW_GAP;
      rows.push(Math.max(below, targets[index]));
    });
    // Up the column: the pull of its children never overlaps a node with the one after it.
    for (let index = nodes.length - 2; index >= 0; index--) {
      const limit = rows[index + 1] - ROW_GAP - (heights.get(nodes[index].id) ?? 0);
      rows[index] = Math.min(rows[index], limit);
    }
    nodes.forEach((node, index) => y.set(node.id, rows[index] ?? 0));
  }

  const nodes: LayoutNode[] = placed.map((node) => {
    const nodeDepth = depth.get(node.id) ?? 0;
    return {
      id: node.id,
      x: CANVAS_PADDING + nodeDepth * (NODE_WIDTH + COLUMN_GAP),
      y: y.get(node.id) ?? 0,
      width: NODE_WIDTH,
      height: heights.get(node.id) ?? 0,
      depth: nodeDepth,
    };
  });
  const edges = graph.edges
    .filter((edge) => y.has(edge.source) && y.has(edge.target))
    .map((edge) => {
      const from = node(nodes, edge.source);
      const to = node(nodes, edge.target);
      return {
        id: edge.id,
        source: edge.source,
        target: edge.target,
        from: { x: from.x + from.width, y: from.y + from.height / 2 },
        to: { x: to.x, y: to.y + to.height / 2 },
      };
    });

  const right = Math.max(CANVAS_PADDING, ...nodes.map((box) => box.x + box.width));
  const bottom = Math.max(CANVAS_PADDING, ...nodes.map((box) => box.y + box.height));
  return { nodes, edges, width: round(right + CANVAS_PADDING), height: round(bottom + CANVAS_PADDING) };
}

/** The cubic Bezier from the right port of a node to the left port of another. */
export function bezierPath(from: Point, to: Point): string {
  const bend = Math.max((to.x - from.x) / 2, 32);
  return [
    `M ${round(from.x)} ${round(from.y)}`,
    `C ${round(from.x + bend)} ${round(from.y)}, ${round(to.x - bend)} ${round(to.y)}, ${round(to.x)} ${round(to.y)}`,
  ].join(' ');
}

/** The depth of every node: the length of the longest path from a node no edge leads to. */
function depthsOf(nodes: readonly CrossplaneMapNode[], edges: readonly CrossplaneMapEdge[]): Map<string, number> {
  const depth = new Map(nodes.map((node) => [node.id, 0]));
  const links = edges.filter((edge) => depth.has(edge.source) && depth.has(edge.target));
  // Each pass moves a depth one step down the graph; a graph without a cycle
  // settles before the last pass, and one with a cycle stops at the last.
  for (let pass = 0; pass <= nodes.length; pass++) {
    let moved = false;
    for (const edge of links) {
      const below = (depth.get(edge.source) ?? 0) + 1;
      if (below > (depth.get(edge.target) ?? 0)) {
        depth.set(edge.target, below);
        moved = true;
      }
    }
    if (!moved) {
      break;
    }
  }
  return depth;
}

/** The ids of the nodes each node's edges lead to, in edge order, each once. */
function childrenOf(edges: readonly CrossplaneMapEdge[], known: ReadonlyMap<string, number>): Map<string, string[]> {
  const children = new Map<string, string[]>();
  for (const edge of edges) {
    if (!known.has(edge.source) || !known.has(edge.target)) {
      continue;
    }
    const kids = children.get(edge.source);
    if (kids === undefined) {
      children.set(edge.source, [edge.target]);
    } else if (!kids.includes(edge.target)) {
      kids.push(edge.target);
    }
  }
  return children;
}

function node(nodes: readonly LayoutNode[], id: string): LayoutNode {
  const found = nodes.find((box) => box.id === id);
  if (!found) {
    throw new Error(`Node ${id} was not placed`);
  }
  return found;
}

function round(value: number): number {
  return Math.round(value * 100) / 100;
}
