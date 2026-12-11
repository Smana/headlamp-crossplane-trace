import type { CSSProperties } from 'react';
import type { NodeStatus } from '../trace/rollup';
import type { CrossplaneMapGraph, CrossplaneMapNode } from './source';

/**
 * A plain overview of a map graph for Storybook: one list per composite
 * resource tree, a status chip on every node, and the reason of each node
 * that is not ready. Headlamp's own map draws the graph inside Headlamp; this
 * view only shows what the map source hands it.
 */

export interface MapGraphOverviewProps {
  /** The graph of one or more composite resource trees. */
  graph: CrossplaneMapGraph;
  /** What could not be loaded for the graph. */
  notices?: readonly string[];
}

const CHIP_COLORS: Record<NodeStatus, CSSProperties> = {
  'not-readable': { background: '#6a1b9a' },
  missing: { background: '#e65100' },
  failing: { background: '#c62828' },
  unknown: { background: '#b26a00' },
  ready: { background: '#2e7d32' },
};

interface Links {
  /** The nodes no edge leads to: the roots of the trees. */
  roots: CrossplaneMapNode[];
  /** The nodes each node's edges lead to, in edge order. */
  children: Map<string, CrossplaneMapNode[]>;
}

/** The trees of a graph: its roots, and the children of every node. */
function linksOf(graph: CrossplaneMapGraph): Links {
  const byId = new Map(graph.nodes.map((node) => [node.id, node]));
  const isChild = new Set(graph.edges.map((edge) => edge.target));
  const children = new Map<string, CrossplaneMapNode[]>();
  for (const edge of graph.edges) {
    const child = byId.get(edge.target);
    if (child) {
      const siblings = children.get(edge.source);
      if (siblings) {
        siblings.push(child);
      } else {
        children.set(edge.source, [child]);
      }
    }
  }
  return { roots: graph.nodes.filter((node) => !isChild.has(node.id)), children };
}

export function MapGraphOverview({ graph, notices = [] }: MapGraphOverviewProps) {
  const { roots, children } = linksOf(graph);

  return (
    <div style={styles.view}>
      <p style={styles.summary}>
        {graph.nodes.length} {plural(graph.nodes.length, 'node')} · {graph.edges.length}{' '}
        {plural(graph.edges.length, 'edge')}
        {countByStatus(graph.nodes).map(([status, count]) => (
          <span key={status} style={styles.tally}>
            <StatusChip status={status} /> {count}
          </span>
        ))}
      </p>
      {notices.length > 0 && (
        <div role="status" style={styles.notices}>
          {notices.map((notice) => (
            <p key={notice} style={styles.notice}>
              {notice}
            </p>
          ))}
        </div>
      )}
      {roots.length === 0 && <p style={styles.empty}>No composite resources to map.</p>}
      <ul style={styles.trees}>
        {roots.map((root) => (
          <MapNodeItem key={root.id} node={root} children={children} />
        ))}
      </ul>
    </div>
  );
}

/** One node and, nested below it, the nodes its edges lead to. */
function MapNodeItem({ node, children: links }: { node: CrossplaneMapNode; children: Links['children'] }) {
  const children = links.get(node.id) ?? [];
  return (
    <li style={styles.item}>
      <div style={styles.node}>
        <StatusChip status={node.status} />
        <strong>
          {node.kind}/{node.name}
        </strong>
        {node.namespace !== '' && <span style={styles.muted}>in {node.namespace}</span>}
        {node.presence !== 'present' && (
          <span style={styles.muted}>· {node.presence === 'missing' ? 'not found' : 'not readable'}</span>
        )}
        {node.reason !== undefined && <span style={styles.reason}>{why(node)}</span>}
      </div>
      {children.length > 0 && (
        <ul style={styles.children}>
          {children.map((child) => (
            <MapNodeItem key={child.id} node={child} children={links} />
          ))}
        </ul>
      )}
    </li>
  );
}

function StatusChip({ status }: { status: NodeStatus }) {
  return <span style={{ ...styles.chip, ...CHIP_COLORS[status] }}>{status}</span>;
}

/** Why a node is not ready: its reason and message, once each. */
function why(node: CrossplaneMapNode): string {
  if (node.message === undefined || node.message === node.reason) {
    return node.reason ?? '';
  }
  return `${node.reason}: ${node.message}`;
}

/** How many nodes have each status, worst first; statuses no node has are left out. */
function countByStatus(nodes: readonly CrossplaneMapNode[]): [NodeStatus, number][] {
  const order: NodeStatus[] = ['not-readable', 'missing', 'failing', 'unknown', 'ready'];
  return order
    .map((status) => [status, nodes.filter((node) => node.status === status).length] as [NodeStatus, number])
    .filter(([, count]) => count > 0);
}

function plural(count: number, noun: string): string {
  return count === 1 ? noun : `${noun}s`;
}

const styles: Record<string, CSSProperties> = {
  view: { color: 'inherit', fontSize: 14, maxWidth: 900 },
  summary: { margin: '0 0 12px', display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' },
  tally: { display: 'inline-flex', alignItems: 'center', gap: 4 },
  trees: { listStyle: 'none', margin: 0, padding: 0, display: 'flex', flexDirection: 'column', gap: 12 },
  item: { margin: 0 },
  // The edge to a child: a vertical line down the left of the nested list.
  children: {
    listStyle: 'none',
    margin: '4px 0 0',
    padding: '4px 0 4px 20px',
    marginLeft: 10,
    borderLeft: '2px solid rgba(128, 128, 128, 0.6)',
    display: 'flex',
    flexDirection: 'column',
    gap: 6,
  },
  node: { display: 'flex', flexWrap: 'wrap', alignItems: 'baseline', gap: 8 },
  muted: { opacity: 0.75 },
  reason: { overflowWrap: 'anywhere' },
  empty: { opacity: 0.8 },
  notices: { border: '1px solid #b26a00', borderRadius: 4, padding: '4px 12px', marginBottom: 8 },
  notice: { margin: '4px 0' },
  // Solid backgrounds with white text, so a status reads the same in light and dark themes.
  chip: { display: 'inline-block', padding: '1px 8px', borderRadius: 10, fontSize: 12, fontWeight: 600, color: '#fff' },
};
