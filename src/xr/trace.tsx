import { useEffect, useMemo, useState, type CSSProperties, type ReactElement } from 'react';
import { MapGraphOverview } from '../map/overview';
import { buildMapGraph } from '../map/source';
import { isFailingStatus, type NodeStatus, type RolledUpNode, type TraceRollup } from '../trace/rollup';
import type { K8sEvent } from '../trace/types';
import { StatusBadge } from '../ui/StatusBadge';
import { baseStyle, cardShadow, fontSans, hairline, ink, monoStyle, outerCardStyle, radius, statusColors, surface } from '../ui/theme';
import {
  clusterPath,
  describeError,
  headlampClusterReader,
  LIST_PATH,
  traceRouteParams,
  type ClusterReader,
  type HeadlampPluginLib,
  type HeadlampRouter,
} from './headlamp';
import { ConditionChip, MonoBadge, ViewStyles } from './list';
import { loadTrace, traceTarget, type LoadedTrace, type TraceTarget } from './trace-loader';

/**
 * The trace page.
 *
 * `TraceView` is the presentational part: it renders a rolled-up trace
 * without a cluster, so Storybook and tests use it directly. Above the tree
 * it draws the trace as a topology diagram, the same one the map source
 * hands to Headlamp's map, so the shape of the trace is visible at a glance.
 * `TracePage` is the live wrapper for Headlamp: it reads the composite
 * resource and its composed resources, rolls them up and renders `TraceView`.
 */

export interface TraceViewProps {
  /** The rolled-up trace of one composite resource. */
  trace: TraceRollup;
  /** What could not be loaded, shown between the callout and the topology diagram. */
  notices?: readonly string[];
  /** Called when the user asks to go back to the composite resource list. */
  onBack?: () => void;
}

/** The props the entrypoint passes to the trace page for the route component it registered. */
export interface TracePageProps {
  /** Headlamp's plugin library, which the entrypoint read from `globalThis.pluginLib`. */
  lib: HeadlampPluginLib;
  /**
   * The trace route's `match`, whose `params` are `group`, `version`, `kind`,
   * `namespace` and `name`, as React Router v5 passes it. Headlamp v0.45
   * renders the route without it, so the page reads the parameters from
   * `useParams()` and from the page's path as well.
   */
  match?: { params: Record<string, string> };
}

export function TraceView({ trace, notices = [], onBack }: TraceViewProps) {
  const { root } = trace;
  // The root cause comes from the nine-state status of the root: what the callout explains is also what the tree highlights.
  const rootCause = root.rootCause;
  const rootCausePath = useMemo(() => new Set(rootCause?.path ?? []), [rootCause]);
  // The same graph the map source builds for Headlamp's map, for this one trace.
  const graph = useMemo(() => buildMapGraph([trace]), [trace]);
  // Only the nodes the user toggled are in here; every other node is open while it is the root or on the root cause path.
  const [toggled, setToggled] = useState<Readonly<Record<string, boolean>>>({});

  return (
    <div style={styles.view}>
      <ViewStyles />
      <header style={styles.header}>
        {onBack && (
          <button type="button" className="xpt-button" aria-label="Back to composite resources" style={styles.back} onClick={onBack}>
            <Chevron direction="left" />
            Composite Resources
          </button>
        )}
        <div style={styles.headingRow}>
          <div>
            <h2 style={styles.title}>
              {root.kind}/{root.name}
            </h2>
            <p style={styles.subtitle}>
              <span style={styles.apiVersion}>
                {root.apiVersion} · namespace {root.namespace}
              </span>
            </p>
          </div>
          <StatusBadge status={trace.status} />
        </div>
      </header>

      {rootCause ? (
        <section role="alert" aria-label="Root cause" style={calloutStyle(rootCause.status)}>
          <div style={styles.calloutHead}>
            <StatusBadge status={rootCause.status} />
            <span style={styles.calloutLabel}>Root cause</span>
          </div>
          <p style={styles.calloutText}>
            <strong>Not Ready.</strong> The deepest resource that is not ready is{' '}
            <strong>
              {rootCause.kind}/{rootCause.name}
            </strong>{' '}
            in namespace <strong>{rootCause.namespace === '' ? '(cluster-scoped)' : rootCause.namespace}</strong>.
          </p>
          {(rootCause.reason !== undefined || rootCause.message !== undefined) && (
            <code style={styles.codeBox}>
              {rootCause.reason}
              {rootCause.reason !== undefined && rootCause.message !== undefined ? ': ' : ''}
              {rootCause.message}
            </code>
          )}
        </section>
      ) : root.nodeStatus === 'Ready' ? (
        <section role="status" aria-label="Composite resource status" style={calloutStyle('ready')}>
          <div style={styles.calloutHead}>
            <StatusBadge status="ready" />
          </div>
          <p style={styles.calloutText}>
            <strong>Ready.</strong> The composite resource {root.kind}/{root.name} and every resource below it are ready.
          </p>
        </section>
      ) : (
        // Not Ready, but nothing below needs attention yet: say which of the states that are not callouts the root is in.
        <section role="status" aria-label="Composite resource status" style={calloutStyle('unknown')}>
          <div style={styles.calloutHead}>
            <StatusBadge status="unknown" label={root.nodeStatus.toLowerCase()} />
          </div>
          <p style={styles.calloutText}>{pendingCallout(root)}</p>
          {(root.reason !== undefined || root.message !== undefined) && (
            <code style={styles.codeBox}>
              {root.reason}
              {root.reason !== undefined && root.message !== undefined ? ': ' : ''}
              {root.message}
            </code>
          )}
        </section>
      )}

      {notices.length > 0 && (
        <div role="status" style={styles.notices}>
          {notices.map((notice) => (
            <p key={notice} style={styles.notice}>
              {notice}
            </p>
          ))}
        </div>
      )}

      <div style={styles.topology}>
        <MapGraphOverview graph={graph} />
      </div>

      <ul style={styles.tree} aria-label={`Trace of ${root.kind} ${root.name}`}>
        <TraceNodeItem
          node={root}
          root
          defaultOpen
          rootCausePath={rootCausePath}
          rootCauseId={rootCause?.nodeId ?? null}
          guide={rootCause ? GUIDE_HIGHLIGHT[rootCause.status] : null}
          toggled={toggled}
          onToggle={setToggled}
        />
      </ul>
    </div>
  );
}

interface TraceNodeItemProps {
  node: RolledUpNode;
  /** Whether the node is the composite resource itself, which has no guide line above it. */
  root?: boolean;
  /** Whether the node is open until the user toggles it: the root and every node on the root cause path are. */
  defaultOpen: boolean;
  rootCausePath: ReadonlySet<string>;
  rootCauseId: string | null;
  /** The colour of the guide lines along the root cause path; null when the trace has no root cause. */
  guide: string | null;
  toggled: Readonly<Record<string, boolean>>;
  onToggle: (update: (previous: Readonly<Record<string, boolean>>) => Readonly<Record<string, boolean>>) => void;
}

/** One node of the tree: its card, why it is not ready, its Warning events and, when open, its children. */
function TraceNodeItem({ node, root = false, defaultOpen, rootCausePath, rootCauseId, guide, toggled, onToggle }: TraceNodeItemProps) {
  const isLeaf = node.children.length === 0;
  const expanded = toggled[node.id] ?? defaultOpen;
  const warnings = node.events.filter((event) => event.type === 'Warning');
  const isRootCause = node.id === rootCauseId;
  const onRootCausePath = rootCausePath.has(node.id);
  const connector: CSSProperties = { ...styles.connector, background: onRootCausePath && guide ? guide : GUIDE };
  const children: CSSProperties = { ...styles.children, borderLeftColor: onRootCausePath && guide ? guide : GUIDE };
  // The node's own reason and message are shown by the Warning event callout when an event carries the same text.
  const shownByEvent = warnings.some(
    (event) => (event.reason ?? 'Warning') === node.reason && (event.message ?? event.reason) === node.message
  );
  const detail =
    isFailingStatus(node.ownStatus) && !shownByEvent && (node.reason !== undefined || node.message !== undefined)
      ? `${node.reason ?? ''}${node.reason !== undefined && node.message !== undefined ? ': ' : ''}${node.message ?? ''}`
      : null;

  return (
    <li style={styles.item} data-node-id={node.id} data-status={node.status}>
      {!root && <span aria-hidden="true" style={connector} />}
      <div style={styles.itemBody}>
        <div className="xpt-node-card" style={{ ...styles.nodeCard, ...(isRootCause ? rootCauseCard(node.status) : undefined) }}>
          <div style={styles.nodeRow}>
            {isLeaf ? (
              <span style={styles.toggleSpacer} aria-hidden="true" />
            ) : (
              <button
                type="button"
                className="xpt-button"
                style={styles.toggle}
                aria-expanded={expanded}
                aria-label={`${expanded ? 'Collapse' : 'Expand'} ${node.kind} ${node.name}`}
                onClick={() => onToggle((previous) => ({ ...previous, [node.id]: !(previous[node.id] ?? defaultOpen) }))}
              >
                <Chevron direction={expanded ? 'down' : 'right'} />
              </button>
            )}
            <strong style={styles.name}>
              {node.kind}/{node.name}
            </strong>
            {node.namespace !== '' && <MonoBadge muted>namespace {node.namespace}</MonoBadge>}
            <StatusBadge status={node.status} />
            {node.status !== node.ownStatus && (
              <span
                style={styles.own}
                title="The status of this resource's own object; the badge is rolled up from its children"
              >
                own: {node.ownStatus}
              </span>
            )}
            <ConditionChip name="Ready" status={node.ready} />
            <ConditionChip name="Synced" status={node.synced} />
            {isRootCause && (
              <span style={{ ...styles.rootCause, background: statusColors[node.status].accent }}>
                Root cause
              </span>
            )}
          </div>
          {detail !== null && <code style={styles.codeBox}>{detail}</code>}
          {warnings.length > 0 && (
            <ul style={styles.events} aria-label={`Warning events of ${node.kind} ${node.name}`}>
              {warnings.map((event, index) => (
                <WarningEvent key={`${event.metadata.name ?? 'event'}-${index}`} event={event} />
              ))}
            </ul>
          )}
        </div>
        {expanded && node.children.length > 0 && (
          <ul style={children}>
            {node.children.map((child) => (
              <TraceNodeItem
                key={child.id}
                node={child}
                defaultOpen={rootCausePath.has(child.id)}
                rootCausePath={rootCausePath}
                rootCauseId={rootCauseId}
                guide={guide}
                toggled={toggled}
                onToggle={onToggle}
              />
            ))}
          </ul>
        )}
      </div>
    </li>
  );
}

function WarningEvent({ event }: { event: K8sEvent }) {
  return (
    <li style={styles.event}>
      <strong>Warning</strong>
      {event.reason && <span style={styles.eventReason}> {event.reason}</span>}
      {event.message && <span>: {event.message}</span>}
      {event.count !== undefined && event.count > 1 && <span style={styles.count}> ×{event.count}</span>}
    </li>
  );
}

/** A chevron drawn in SVG with a 1.5px `currentColor` stroke: left for the back button, right or down for a toggle. */
function Chevron({ direction }: { direction: 'left' | 'right' | 'down' }) {
  return (
    <svg
      width={16}
      height={16}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
      style={{ display: 'inline-block', flexShrink: 0, transform: direction === 'down' ? 'rotate(90deg)' : direction === 'left' ? 'rotate(180deg)' : undefined }}
    >
      <path d="m9 6 6 6-6 6" />
    </svg>
  );
}

/**
 * The sentence of the callout for a root that is not Ready while nothing in
 * its trace is a callout status: it names the state the root is in
 * (`Progressing`, `Paused` or `Unknown`) and says that nothing below it needs
 * attention.
 */
function pendingCallout(root: RolledUpNode): ReactElement {
  const composite = (
    <strong>
      {root.kind}/{root.name}
    </strong>
  );
  switch (root.nodeStatus) {
    case 'Paused':
      return (
        <>
          <strong>Not Ready yet.</strong> Reconciliation of {composite} is paused, so nothing changes until it is resumed.
        </>
      );
    case 'Unknown':
      return (
        <>
          <strong>Status unknown.</strong> {composite} has no Ready condition yet, and nothing below it is failing, missing, not readable or being deleted.
        </>
      );
    default:
      return (
        <>
          <strong>Not Ready yet.</strong> {composite} is still being reconciled, and nothing below it is failing, missing, not readable or being deleted.
        </>
      );
  }
}

/** The callout at the top of the page: a white card with a 4px accent bar in the colour of the status it explains. */
function calloutStyle(status: NodeStatus): CSSProperties {
  return { ...styles.callout, borderLeftColor: statusColors[status].accent };
}

/** The tree card of the root cause: a semantic border on a tint light enough for its badges to keep their own. */
function rootCauseCard(status: NodeStatus): CSSProperties {
  return { borderColor: statusColors[status].border, background: ROOT_CAUSE_TINT[status] };
}

/** The tree guide line between two nodes. */
const GUIDE = '#cbd5e1';

/** The guide line along the root cause path, in a rose, amber or violet lighter than the accent bar of the callout. */
const GUIDE_HIGHLIGHT: Record<NodeStatus, string> = {
  failing: '#fb7185',
  missing: '#fbbf24',
  'not-readable': '#a78bfa',
  unknown: '#94a3b8',
  ready: '#86efac',
};

/** The background of the root-cause card: softer than the `bg` of its status, which its badge uses. */
const ROOT_CAUSE_TINT: Record<NodeStatus, string> = {
  failing: '#fff7f7',
  missing: '#fffcf5',
  'not-readable': '#faf8ff',
  unknown: '#fafafa',
  ready: '#f7fffa',
};

/** The live trace page: reads the route, loads the trace through Headlamp and renders `TraceView`. */
export function TracePage({ lib, match }: TracePageProps) {
  // A hook of Headlamp's router, called on every render like any hook: the
  // library does not change between the renders of a page.
  const hookParams = lib.ReactRouter?.useParams?.();
  const params = useMemo(() => traceRouteParams(hookParams, match?.params), [hookParams, match?.params]);
  const reader = useMemo(() => headlampClusterReader(lib.ApiProxy), [lib]);
  const target = useMemo(() => traceTarget(params), [params]);

  if (!target) {
    return (
      <p role="status" style={styles.message}>
        Crossplane Trace: open a composite resource in the list to see its trace.
      </p>
    );
  }
  return <LoadingTracePage key={traceKey(target)} reader={reader} target={target} lib={lib} />;
}

/** The route of one composite resource as one string, to key the page's state by it. */
function traceKey(target: TraceTarget): string {
  return `${target.group}/${target.version}/${target.kind}/${target.namespace}/${target.name}`;
}

interface LoadingTracePageProps {
  reader: ClusterReader;
  target: TraceTarget;
  /** Headlamp's library, which gives the page its back button through its router; absent outside Headlamp. */
  lib: HeadlampPluginLib;
}

/** Loads the trace of `target` once and shows the result. Its parent keys it by the route. */
function LoadingTracePage({ reader, target, lib }: LoadingTracePageProps) {
  const [loaded, setLoaded] = useState<LoadedTrace | null>(null);

  useEffect(() => {
    let active = true;
    loadTrace(reader, target).then(
      (result) => {
        if (active) {
          setLoaded(result);
        }
      },
      (reason: unknown) => {
        if (active) {
          setLoaded({ state: 'error', target, message: `Could not load the trace: ${describeError(reason)}` });
        }
      }
    );
    return () => {
      active = false;
    };
  }, [reader, target]);

  if (!loaded) {
    return (
      <p role="status" style={styles.message}>
        Loading the trace of {target.kind} {target.name}…
      </p>
    );
  }
  return <TraceResult loaded={loaded} lib={lib} />;
}

/** The loaded trace, or why there is none. */
export function TraceResult({ loaded, lib }: { loaded: LoadedTrace; lib?: HeadlampPluginLib }) {
  if (loaded.state === 'trace') {
    const router = lib?.ReactRouter;
    if (lib && router) {
      return <NavigatingTraceView trace={loaded.trace} notices={loaded.notices} lib={{ ...lib, ReactRouter: router }} />;
    }
    return <TraceView trace={loaded.trace} notices={loaded.notices} />;
  }

  const { target } = loaded;
  const apiVersion = target.group === '' ? target.version : `${target.group}/${target.version}`;
  return (
    <p role="alert" style={{ ...styles.message, color: statusColors.failing.text }}>
      {loaded.state === 'not-found'
        ? `${target.kind} ${target.name} was not found in namespace ${target.namespace} (${apiVersion}).`
        : loaded.message}
    </p>
  );
}

/** The trace view with its back button wired to Headlamp's router. Rendered only inside Headlamp, where the router exists. */
function NavigatingTraceView({ trace, notices, lib }: { trace: TraceRollup; notices: string[]; lib: HeadlampPluginLib & { ReactRouter: HeadlampRouter } }) {
  const history = lib.ReactRouter.useHistory();
  return <TraceView trace={trace} notices={notices} onBack={() => history.push(clusterPath(lib, LIST_PATH))} />;
}

/** Where a node card's toggle sits from the left of the card, in CSS pixels: its 1px border, 8px of padding and half of its 22px width. */
const TOGGLE_CENTRE = 20;

const styles: Record<string, CSSProperties> = {
  view: { ...baseStyle, ...outerCardStyle, padding: 20, fontSize: 14, maxWidth: 1100 },
  // A message of the page that stands alone, outside the view's card.
  message: { ...baseStyle, padding: 12 },
  header: { margin: '0 0 16px' },
  back: {
    fontFamily: fontSans,
    display: 'inline-flex',
    alignItems: 'center',
    gap: 4,
    padding: '4px 10px 4px 6px',
    borderRadius: radius.pill,
    border: `1px solid ${hairline}`,
    background: surface,
    color: ink.muted,
    fontSize: 13,
    fontWeight: 600,
    lineHeight: '18px',
    cursor: 'pointer',
    marginBottom: 12,
  },
  headingRow: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: '8px 16px' },
  title: { margin: 0, fontSize: 22, fontWeight: 650, lineHeight: 1.25, letterSpacing: '-0.02em', textWrap: 'balance' },
  subtitle: { margin: '4px 0 0' },
  apiVersion: { ...monoStyle, fontSize: 12, color: ink.muted },
  callout: {
    background: surface,
    border: `1px solid ${hairline}`,
    borderLeftWidth: 4,
    borderRadius: radius.outer,
    padding: '12px 16px',
    marginBottom: 12,
  },
  calloutHead: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '6px 10px', marginBottom: 6 },
  // The tracked label that names the callout, next to its badge.
  calloutLabel: { color: ink.muted, fontSize: 11, fontWeight: 600, letterSpacing: '0.06em', textTransform: 'uppercase' },
  calloutText: { margin: 0 },
  codeBox: {
    ...monoStyle,
    display: 'block',
    margin: '8px 0 0',
    padding: '6px 10px',
    border: `1px solid ${hairline}`,
    borderRadius: 6,
    background: '#f8fafc',
    fontSize: 12,
    lineHeight: '18px',
    whiteSpace: 'pre-wrap',
    overflowWrap: 'anywhere',
  },
  notices: { border: `1px solid ${statusColors.missing.border}`, borderRadius: radius.inner, background: statusColors.missing.bg, color: statusColors.missing.text, padding: '4px 12px', marginBottom: 12 },
  notice: { margin: '4px 0' },
  // The topology diagram, spaced from the tree below it.
  topology: { marginBottom: 16 },
  tree: { listStyle: 'none', margin: 0, padding: 0 },
  // Each item is a connector followed by the node's card and, below it, its children.
  item: { display: 'flex', margin: 0, padding: 0 },
  // Meets the centre of the card's first line: its 1px border, 10px of padding and half of a 20px line.
  connector: { width: 12, height: 1, marginTop: 21, flexShrink: 0 },
  itemBody: { flex: 1, minWidth: 0 },
  nodeCard: { background: surface, border: `1px solid ${hairline}`, borderRadius: radius.inner, boxShadow: cardShadow },
  nodeRow: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '6px 10px', padding: '10px 12px 10px 8px', minHeight: 40, boxSizing: 'border-box' },
  toggle: {
    fontFamily: fontSans,
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: 22,
    height: 22,
    padding: 0,
    borderRadius: 6,
    border: `1px solid ${hairline}`,
    background: surface,
    color: ink.muted,
    cursor: 'pointer',
  },
  toggleSpacer: { display: 'inline-block', width: 22, flexShrink: 0 },
  name: { ...monoStyle, fontSize: 13, fontWeight: 600, whiteSpace: 'nowrap' },
  own: { ...monoStyle, fontSize: 12, color: ink.muted, whiteSpace: 'nowrap' },
  // A solid pill, so it reads on the tint of the root-cause card.
  rootCause: { display: 'inline-block', padding: '1px 8px', borderRadius: radius.pill, color: surface, fontSize: 11, fontWeight: 600, lineHeight: '16px', letterSpacing: '0.04em', textTransform: 'uppercase', whiteSpace: 'nowrap' },
  // The children's list drops its guide from the centre of the parent's toggle: 1px border, 8px padding, 11px.
  children: { listStyle: 'none', margin: `8px 0 0 ${TOGGLE_CENTRE - 1}px`, padding: 0, borderLeft: `1px solid ${GUIDE}` },
  events: {
    margin: '0 12px 10px 40px',
    padding: '6px 10px',
    listStyle: 'none',
    border: `1px solid ${statusColors.missing.border}`,
    borderRadius: 6,
    background: statusColors.missing.bg,
    color: statusColors.missing.text,
    fontSize: 12,
    lineHeight: '18px',
    overflowWrap: 'anywhere',
  },
  event: { margin: 0 },
  eventReason: { ...monoStyle, fontWeight: 600 },
  count: { opacity: 0.8 },
};

