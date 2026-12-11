import { useId, type CSSProperties } from 'react';
import type { NodeStatus } from '../trace/rollup';
import { StatusBadge, StatusIcon } from '../ui/StatusBadge';
import {
  baseStyle,
  fontMono,
  fontSans,
  hairline,
  ink,
  innerCardStyle,
  outerCardStyle,
  radius,
  statusColors,
  surface,
} from '../ui/theme';
import {
  BASE_HEIGHT,
  NODE_WIDTH,
  REASON_ROW,
  bezierPath,
  layoutGraph,
  type LayoutEdge,
  type LayoutNode,
} from './layout';
import type { CrossplaneMapGraph, CrossplaneMapNode } from './source';

/**
 * A visual overview of a map graph: a layered left-to-right SVG node-and-edge
 * topology diagram, with a status pill and the reason of each node that is
 * not ready inside its card. Headlamp's own map draws the graph inside
 * Headlamp; this view only shows what the map source hands it.
 *
 * `TraceView` renders it above the trace's tree for the one trace it shows,
 * and the Storybook stories render it for each fixture. The card fills the
 * width of its container, and scrolls sideways when the diagram is wider.
 */

export interface MapGraphOverviewProps {
  /** The graph of one or more composite resource trees. */
  graph: CrossplaneMapGraph;
  /** What could not be loaded for the graph. */
  notices?: readonly string[];
}

/** The icon size of a status pill drawn in SVG. */
const PILL_ICON = 12;
/** The height of a status pill drawn in SVG. */
const PILL_HEIGHT = 18;
/** The width a character of a pill label takes, at 11px. */
const PILL_CHAR = 6.1;
/** How many characters fit on a line of a card, at 11px monospace. */
const DETAIL_CHARS = Math.floor((NODE_WIDTH - 30) / 6.6);
/** How many characters of a name fit on its line, at 13px monospace. */
const NAME_CHARS = Math.floor((NODE_WIDTH - 30) / 7.8);

export function MapGraphOverview({ graph, notices = [] }: MapGraphOverviewProps) {
  const uid = useId().replace(/[^a-zA-Z0-9]/g, '');
  const layout = layoutGraph(graph, (node) => nodeHeight(reasonOf(node) !== undefined));
  const nodesById = byId(graph);

  return (
    <section style={styles.view}>
      <header style={styles.header}>
        <h3 style={styles.title}>Crossplane Resource Topology</h3>
        <div style={styles.chips}>
          <span style={styles.metric}>{`${graph.nodes.length} ${plural(graph.nodes.length, 'node')}`}</span>
          <span style={styles.metric}>{`${graph.edges.length} ${plural(graph.edges.length, 'edge')}`}</span>
          {countByStatus(graph.nodes).map(([status, count]) => (
            <StatusBadge key={status} status={status} count={count} />
          ))}
        </div>
      </header>
      {notices.length > 0 && (
        <div role="status" style={styles.notices}>
          {notices.map((notice) => (
            <p key={notice} style={styles.notice}>
              {notice}
            </p>
          ))}
        </div>
      )}
      {graph.nodes.length === 0 ? (
        <p style={styles.empty}>No composite resources to map.</p>
      ) : (
        <div style={styles.canvas}>
          <svg
            viewBox={`0 0 ${layout.width} ${layout.height}`}
            role="list"
            aria-label={topologyLabel(graph)}
            style={{ ...styles.svg, width: layout.width, height: layout.height }}
          >
            {layout.edges.map((edge) => (
              <TopologyEdge key={edge.id} edge={edge} byId={nodesById} />
            ))}
            {layout.nodes.map((node, index) => (
              <TopologyNode key={node.id} node={nodesById.get(node.id)} box={node} clipId={`${uid}-${index}`} />
            ))}
          </svg>
        </div>
      )}
    </section>
  );
}

/** One edge: a cubic Bezier from the parent's right port to the child's left port. */
function TopologyEdge({ edge, byId }: { edge: LayoutEdge; byId: ReadonlyMap<string, CrossplaneMapNode> }) {
  const target = byId.get(edge.target);
  const colors = statusColors[target?.status ?? 'unknown'];
  const dashed = target?.status === 'missing' || target?.status === 'not-readable';
  const calm = target === undefined || target.status === 'ready' || target.status === 'unknown';
  const style: CSSProperties = calm
    ? { stroke: '#cbd5e1', strokeWidth: 1.5 }
    : { stroke: colors.accent, strokeWidth: 2, ...(dashed ? { strokeDasharray: '5 4' } : {}) };

  return (
    <g role="listitem" aria-label={`${nameOf(byId.get(edge.source))} to ${nameOf(target)}`}>
      <path d={bezierPath(edge.from, edge.to)} style={style} fill="none" />
      <Port point={edge.from} color={style.stroke as string} />
      <Port point={edge.to} color={style.stroke as string} />
    </g>
  );
}

/** The small circle at an end of an edge. */
function Port({ point, color }: { point: { x: number; y: number }; color: string }) {
  return <circle cx={point.x} cy={point.y} r={3} fill={color} stroke={surface} strokeWidth={1} />;
}

/** One node: a rounded card with an accent bar, its kind, name, scope, status and reason. */
function TopologyNode({
  node,
  box,
  clipId,
}: {
  node: CrossplaneMapNode | undefined;
  box: LayoutNode;
  clipId: string;
}) {
  if (!node) {
    return null;
  }
  const colors = statusColors[node.status];
  const reason = reasonOf(node);
  const textX = box.x + 18;
  const right = box.x + box.width - 12;
  const scope = node.presence === 'missing' ? 'not found' : node.presence === 'not-readable' ? 'not readable' : '';
  const detail = [node.apiVersion, node.namespace === '' ? 'cluster-scoped' : node.namespace, scope]
    .filter((part) => part !== '')
    .join(' · ');
  const pillWidth = Math.round(7 + PILL_ICON + 4 + node.status.length * PILL_CHAR + 8);
  const pillX = right - pillWidth;

  return (
    <g role="listitem" aria-label={nodeLabel(node)} data-topology-node={node.id}>
      <clipPath id={clipId}>
        <rect x={box.x} y={box.y} width={box.width} height={box.height} rx={10} />
      </clipPath>
      <clipPath id={`${clipId}-text`}>
        <rect x={textX} y={box.y} width={right - textX} height={box.height} />
      </clipPath>
      <rect x={box.x} y={box.y} width={box.width} height={box.height} rx={10} fill={surface} stroke={hairline} />
      <rect x={box.x} y={box.y} width={4} height={box.height} fill={colors.accent} clipPath={`url(#${clipId})`} />
      <text x={textX} y={box.y + 22} style={{ ...styles.kind, fontFamily: fontSans }}>
        {truncate((node.kind ?? '').toUpperCase(), 22)}
      </text>
      <g style={{ color: colors.text }}>
        <rect
          x={pillX}
          y={box.y + 8}
          width={pillWidth}
          height={PILL_HEIGHT}
          rx={PILL_HEIGHT / 2}
          fill={colors.bg}
          stroke={colors.border}
        />
        <StatusIcon status={node.status} size={PILL_ICON} x={pillX + 7} y={box.y + 11} />
        <text x={pillX + 7 + PILL_ICON + 4} y={box.y + 17} dominantBaseline="central" style={styles.pillText}>
          {node.status}
        </text>
      </g>
      <g clipPath={`url(#${clipId}-text)`} style={{ fontFamily: fontMono }}>
        <text x={textX} y={box.y + 43} style={styles.name}>
          {truncate(node.name, NAME_CHARS)}
        </text>
        <text x={textX} y={box.y + 62} style={styles.detail}>
          {truncate(detail, DETAIL_CHARS)}
        </text>
        {reason !== undefined && (
          <text x={textX} y={box.y + BASE_HEIGHT + 16} style={{ ...styles.reason, fill: colors.text }}>
            {truncate(reason, DETAIL_CHARS)}
          </text>
        )}
      </g>
    </g>
  );
}

/** Why a node is not ready: its reason and message, once each; `undefined` when it is ready. */
function reasonOf(node: CrossplaneMapNode): string | undefined {
  if (node.status === 'ready' || node.reason === undefined) {
    return undefined;
  }
  if (node.message === undefined || node.message === node.reason) {
    return node.reason;
  }
  return `${node.reason}: ${node.message}`;
}

/** `Kind/name`, the way a resource is named on the command line. */
function nameOf(node: CrossplaneMapNode | undefined): string {
  return node ? `${node.kind}/${node.name}` : 'unknown';
}

/** What a screen reader reads for a node: its name, scope, presence, status and reason. */
function nodeLabel(node: CrossplaneMapNode): string {
  const scope = node.presence === 'missing' ? ', not found' : node.presence === 'not-readable' ? ', not readable' : '';
  const namespace = node.namespace === '' ? '' : ` in ${node.namespace}`;
  const reason = reasonOf(node);
  return `${nameOf(node)}${namespace}${scope}, ${node.status}${reason ? `: ${reason}` : ''}`;
}

function topologyLabel(graph: CrossplaneMapGraph): string {
  return `Crossplane resource topology: ${graph.nodes.length} ${plural(graph.nodes.length, 'node')}, ${graph.edges.length} ${plural(graph.edges.length, 'edge')}`;
}

/** The height of a card: one row more when it shows a failure reason. */
function nodeHeight(hasReason: boolean): number {
  return BASE_HEIGHT + (hasReason ? REASON_ROW : 0);
}

/** A line cut to `max` characters, ending in an ellipsis when it was cut. */
function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

function byId(graph: CrossplaneMapGraph): ReadonlyMap<string, CrossplaneMapNode> {
  return new Map(graph.nodes.map((node) => [node.id, node]));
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
  // Fills its container, so the diagram is as wide as the view that renders it.
  view: { ...baseStyle, ...outerCardStyle, boxSizing: 'border-box', width: '100%', fontSize: 14 },
  header: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
    marginBottom: 12,
  },
  title: { margin: 0, fontSize: 15, fontWeight: 650, letterSpacing: '-0.01em', color: ink.text },
  chips: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6 },
  metric: {
    padding: '2px 10px',
    borderRadius: radius.pill,
    border: `1px solid ${hairline}`,
    background: '#f8fafc',
    color: ink.muted,
    fontSize: 12,
    fontWeight: 600,
    fontVariantNumeric: 'tabular-nums',
    lineHeight: '16px',
  },
  // The diagram keeps its laid-out size, so a wide one scrolls here instead of shrinking.
  canvas: { overflowX: 'auto' },
  svg: { ...baseStyle, display: 'block' },
  kind: { fontSize: 10, fontWeight: 700, letterSpacing: '0.08em', fill: ink.muted },
  pillText: { fontSize: 11, fontWeight: 600, fill: 'currentColor' },
  name: { fontSize: 13, fontWeight: 600, fill: ink.text },
  detail: { fontSize: 11, fill: ink.muted },
  reason: { fontSize: 11, fontWeight: 500 },
  notices: {
    ...innerCardStyle,
    display: 'flex',
    flexDirection: 'column',
    gap: 2,
    padding: '8px 12px',
    marginBottom: 12,
    background: '#fffbeb',
    borderColor: '#fde68a',
    color: '#b45309',
  },
  notice: { margin: 0, fontFamily: fontMono, fontSize: 12 },
  empty: { margin: 0, color: ink.muted, fontSize: 13 },
};
