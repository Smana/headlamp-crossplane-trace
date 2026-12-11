import { useEffect, useMemo, useState, type CSSProperties } from 'react';
import { isFailingStatus, type RolledUpNode, type TraceRollup } from '../trace/rollup';
import type { K8sEvent } from '../trace/types';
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
import { StatusChip } from './list';
import { loadTrace, traceTarget, type LoadedTrace, type TraceTarget } from './trace-loader';

/**
 * The trace page.
 *
 * `TraceView` is the presentational part: it renders a rolled-up trace
 * without a cluster, so Storybook and tests use it directly.
 * `TracePage` is the live wrapper for Headlamp: it reads the composite
 * resource and its composed resources, rolls them up and renders `TraceView`.
 */

export interface TraceViewProps {
  /** The rolled-up trace of one composite resource. */
  trace: TraceRollup;
  /** What could not be loaded, shown between the banner and the tree. */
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
  const { root, failingLeaf } = trace;
  const failingPath = useMemo(() => new Set(trace.failingPath), [trace.failingPath]);
  // Only the nodes the user toggled are in here; every other node is open while it is the root or on the failing path.
  const [toggled, setToggled] = useState<Readonly<Record<string, boolean>>>({});

  return (
    <div style={styles.view}>
      <header style={styles.header}>
        <div>
          <h2 style={styles.title}>
            {root.kind}/{root.name}
          </h2>
          <p style={styles.subtitle}>
            {root.apiVersion} · namespace {root.namespace}
          </p>
        </div>
        {onBack && (
          <button type="button" style={styles.back} onClick={onBack}>
            Back to composite resources
          </button>
        )}
      </header>

      {failingLeaf ? (
        <section role="alert" aria-label="Failing leaf" style={{ ...styles.banner, ...styles.failingBanner }}>
          <p style={styles.bannerTitle}>
            <strong>Not Ready.</strong> The deepest resource that is not ready is{' '}
            <strong>
              {failingLeaf.kind}/{failingLeaf.name}
            </strong>{' '}
            in namespace <strong>{failingLeaf.namespace === '' ? '(cluster-scoped)' : failingLeaf.namespace}</strong>.
          </p>
          <p style={styles.bannerDetail}>
            <StatusChip status={failingLeaf.status} />
            {failingLeaf.reason && <span style={styles.reason}>{failingLeaf.reason}</span>}
            {failingLeaf.message && <span> {failingLeaf.message}</span>}
          </p>
        </section>
      ) : (
        <section role="status" aria-label="Composite resource status" style={{ ...styles.banner, ...styles.readyBanner }}>
          <p style={styles.bannerTitle}>
            <strong>Ready.</strong> The composite resource {root.kind}/{root.name} and every resource below it are ready.
          </p>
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

      <ul style={styles.tree} aria-label={`Trace of ${root.kind} ${root.name}`}>
        <TraceNodeItem node={root} defaultOpen failingPath={failingPath} failingLeafId={failingLeaf?.nodeId ?? null} toggled={toggled} onToggle={setToggled} />
      </ul>
    </div>
  );
}

interface TraceNodeItemProps {
  node: RolledUpNode;
  /** Whether the node is open until the user toggles it: the root and every node on the failing path are. */
  defaultOpen: boolean;
  failingPath: ReadonlySet<string>;
  failingLeafId: string | null;
  toggled: Readonly<Record<string, boolean>>;
  onToggle: (update: (previous: Readonly<Record<string, boolean>>) => Readonly<Record<string, boolean>>) => void;
}

/** One node of the tree: its line, why it is not ready, its Warning events and, when open, its children. */
function TraceNodeItem({ node, defaultOpen, failingPath, failingLeafId, toggled, onToggle }: TraceNodeItemProps) {
  const isLeaf = node.children.length === 0;
  const expanded = toggled[node.id] ?? defaultOpen;
  const warnings = node.events.filter((event) => event.type === 'Warning');
  const isFailingLeaf = node.id === failingLeafId;

  return (
    <li style={styles.item} data-node-id={node.id} data-status={node.status}>
      <div style={{ ...styles.row, ...(isFailingLeaf ? styles.failingRow : undefined) }}>
        {isLeaf ? (
          <span style={styles.toggleSpacer} aria-hidden="true" />
        ) : (
          <button
            type="button"
            style={styles.toggle}
            aria-expanded={expanded}
            aria-label={`${expanded ? 'Collapse' : 'Expand'} ${node.kind} ${node.name}`}
            onClick={() => onToggle((previous) => ({ ...previous, [node.id]: !(previous[node.id] ?? defaultOpen) }))}
          >
            {expanded ? '▾' : '▸'}
          </button>
        )}
        <strong style={styles.name}>
          {node.kind}/{node.name}
        </strong>
        {node.namespace !== '' && <span style={styles.namespace}>namespace {node.namespace}</span>}
        <StatusChip status={node.status} />
        {node.status !== node.ownStatus && (
          <span
            style={styles.own}
            title="The status of this resource's own object; the badge is rolled up from its children"
          >
            own: {node.ownStatus}
          </span>
        )}
        <span style={styles.condition}>Ready: {node.ready ?? '—'}</span>
        <span style={styles.condition}>Synced: {node.synced ?? '—'}</span>
        {isFailingLeaf && <span style={styles.leafTag}>deepest failure</span>}
      </div>
      {isFailingStatus(node.ownStatus) && (node.reason !== undefined || node.message !== undefined) && (
        <p style={styles.detail}>
          {node.reason && <strong>{node.reason}</strong>}
          {node.reason && node.message ? ': ' : ''}
          {node.message}
        </p>
      )}
      {warnings.length > 0 && (
        <ul style={styles.events} aria-label={`Warning events of ${node.kind} ${node.name}`}>
          {warnings.map((event, index) => (
            <WarningEvent key={`${event.metadata.name ?? 'event'}-${index}`} event={event} />
          ))}
        </ul>
      )}
      {expanded && node.children.length > 0 && (
        <ul style={styles.children}>
          {node.children.map((child) => (
            <TraceNodeItem
              key={child.id}
              node={child}
              defaultOpen={failingPath.has(child.id)}
              failingPath={failingPath}
              failingLeafId={failingLeafId}
              toggled={toggled}
              onToggle={onToggle}
            />
          ))}
        </ul>
      )}
    </li>
  );
}

function WarningEvent({ event }: { event: K8sEvent }) {
  return (
    <li style={styles.event}>
      <strong>Warning</strong>
      {event.reason && <span> {event.reason}</span>}
      {event.message && <span>: {event.message}</span>}
      {event.count !== undefined && event.count > 1 && <span style={styles.count}> ×{event.count}</span>}
    </li>
  );
}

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
      <p role="status" style={styles.view}>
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
      <p role="status" style={styles.view}>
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
    <p role="alert" style={styles.view}>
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

const styles: Record<string, CSSProperties> = {
  view: { color: 'inherit', fontSize: 14, padding: 12, maxWidth: 1100 },
  header: { display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 12, marginBottom: 8 },
  title: { margin: 0, fontSize: 20 },
  subtitle: { margin: '2px 0 0', opacity: 0.8 },
  back: { padding: '4px 10px', borderRadius: 4, cursor: 'pointer', fontSize: 13, color: 'inherit', background: 'none', border: '1px solid rgba(128, 128, 128, 0.6)' },
  banner: { border: '1px solid', borderLeftWidth: 6, borderRadius: 4, padding: '8px 12px', margin: '8px 0' },
  failingBanner: { borderColor: '#c62828', background: 'rgba(198, 40, 40, 0.12)' },
  readyBanner: { borderColor: '#2e7d32', background: 'rgba(46, 125, 50, 0.12)' },
  bannerTitle: { margin: 0 },
  bannerDetail: { margin: '6px 0 0', overflowWrap: 'anywhere' },
  reason: { fontWeight: 600, marginLeft: 8 },
  notices: { border: '1px solid #b26a00', borderRadius: 4, padding: '4px 12px', marginBottom: 8 },
  notice: { margin: '4px 0' },
  tree: { listStyle: 'none', margin: 0, padding: 0 },
  item: { margin: 0, padding: 0 },
  children: { listStyle: 'none', margin: 0, padding: '0 0 0 22px', borderLeft: '1px solid rgba(128, 128, 128, 0.4)' },
  row: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '2px 10px', padding: '4px 6px', borderRadius: 4 },
  failingRow: { outline: '2px solid #c62828' },
  toggle: { display: 'inline-block', width: 20, padding: 0, border: 'none', background: 'none', color: 'inherit', font: 'inherit', fontSize: 14, cursor: 'pointer', textAlign: 'center' },
  toggleSpacer: { display: 'inline-block', width: 20 },
  name: { whiteSpace: 'nowrap' },
  namespace: { opacity: 0.8 },
  own: { opacity: 0.8, fontSize: 12 },
  condition: { fontSize: 12, opacity: 0.85, whiteSpace: 'nowrap' },
  leafTag: { fontSize: 12, fontWeight: 600, color: '#c62828' },
  detail: { margin: '0 0 0 30px', overflowWrap: 'anywhere' },
  events: { margin: '2px 0 4px 30px', padding: 0, listStyle: 'disc inside', overflowWrap: 'anywhere' },
  event: { margin: 0 },
  count: { opacity: 0.7 },
};
