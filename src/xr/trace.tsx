import { useEffect, useMemo, useRef, useState, type ReactElement } from 'react';
import { Alert, Box, Button, Chip, Link, Paper, Skeleton, Typography } from '@mui/material';
import { alpha, useTheme, type Theme } from '@mui/material/styles';
import { MapGraphOverview } from '../map/overview';
import { buildMapGraph } from '../map/source';
import { refId, useTrace, type TraceFetcher, type TraceTarget, type UseTraceState } from '../data/useTrace';
import { stuckThresholdMs, useCrossplaneSettings } from '../integrations/settings';
import { isFailingStatus, type RolledUpNode, type TraceRollup } from '../trace/rollup';
import type { NodeStatus } from '../trace/status';
import type { K8sEvent } from '../trace/types';
import { StatusBadge, statusInk } from '../ui/StatusBadge';
import { fontMono, fontSans } from '../ui/theme';
import {
  clusterPath,
  LIST_PATH,
  traceRouteParams,
  traceTargetOf,
  type HeadlampPluginLib,
  type HeadlampRouter,
} from './headlamp';
import { ConditionChip, MonoBadge, ViewStyles } from './list';
import { formatTraceCommand, resourceDetailRoute, sortEventsNewestFirst } from './trace-helpers';

/**
 * The trace page.
 *
 * `TraceView` is the presentational part: it renders a rolled-up trace
 * without a cluster, so Storybook and tests use it directly. Above the tree
 * it draws the trace as a topology diagram, the same one the map source
 * hands to Headlamp's map, so the shape of the trace is visible at a glance.
 * `TracePage` is the live wrapper for Headlamp: it reads the composite
 * resource its route names from the cluster through `useTrace`, and renders
 * a skeleton while the trace is read, an alert with a Retry button when it
 * could not be, and `TraceView` once it is.
 *
 * Every colour of `TraceView` comes from Headlamp's MUI theme, so the page
 * reads in light and dark mode alike; no colour is spelled in this file.
 */

export interface TraceViewProps {
  /** The rolled-up trace of one composite resource. */
  trace: TraceRollup;
  /** What could not be loaded, shown between the callout and the topology diagram. */
  notices?: readonly string[];
  /** Called when the user asks to go back to the composite resource list. */
  onBack?: () => void;
  /** Called when the user asks for the trace again. The header shows a Refresh button only when given. */
  onRefresh?: () => void;
  /** Whether the trace is being read again: the Refresh button waits, and the trace on the page stays until the new one arrives. */
  refreshing?: boolean;
  /**
   * Where the name of a node leads: Headlamp's detail page of the resource,
   * outside any cluster, by default. The live page adds Headlamp's `/c/<cluster>`.
   */
  nodeHref?: (node: RolledUpNode) => string;
}

/** The props the entrypoint passes to the trace page for the route component it registered. */
export interface TracePageProps {
  /** Headlamp's plugin library, which the entrypoint read from `globalThis.pluginLib`. */
  lib: HeadlampPluginLib;
  /**
   * The trace route's `match`, whose `params` are `group`, `version`, `kind`,
   * `namespace` and `name`, as React Router v5 passes it; `namespace` is
   * `CLUSTER_SCOPE` for a `Cluster` composite. Headlamp v0.45 renders the
   * route without it, so the page reads the parameters from `useParams()`
   * and from the page's path as well.
   */
  match?: { params: Record<string, string> };
  /**
   * Reads the trace from the cluster: Headlamp's `ApiProxy`, as `useTrace`
   * finds it in the plugin library, by default. A test or a story injects a
   * fake, as the list takes a `listAdapter`.
   */
  fetcher?: TraceFetcher;
}

/** Headlamp's route to the detail page of a node's resource. */
function detailRouteOf(node: RolledUpNode): string {
  return resourceDetailRoute({
    apiVersion: node.apiVersion,
    kind: node.kind,
    name: node.name,
    ...(node.namespace === '' ? {} : { namespace: node.namespace }),
  });
}

/** What became of the Copy button's last click. */
type CopyState = 'idle' | 'copied' | 'unavailable';

/** How long the Copy button says it copied before it offers to copy again. */
const COPIED_MS = 2000;

export function TraceView({ trace, notices = [], onBack, onRefresh, refreshing = false, nodeHref = detailRouteOf }: TraceViewProps) {
  const { root } = trace;
  // The root cause comes from the nine-state status of the root: what the callout explains is also what the tree highlights.
  const rootCause = root.rootCause;
  const rootCausePath = useMemo(() => new Set(rootCause?.path ?? []), [rootCause]);
  // The same graph the map source builds for Headlamp's map, for this one trace.
  const graph = useMemo(() => buildMapGraph([trace]), [trace]);
  // Only the nodes the user toggled are in here; every other node is open while it is the root or on the root cause path.
  const [toggled, setToggled] = useState<Readonly<Record<string, boolean>>>({});
  // The CLI command that reproduces this trace, for the Copy button to write to the clipboard.
  const command = formatTraceCommand(rootRef(root));
  const [copyState, setCopyState] = useState<CopyState>('idle');

  return (
    <Box component="section" sx={styles.view}>
      <ViewStyles />
      <Box component="header" sx={styles.header}>
        {onBack && (
          <Button
            size="small"
            color="inherit"
            aria-label="Back to composite resources"
            startIcon={<Chevron direction="left" />}
            onClick={onBack}
            sx={styles.back}
          >
            Composite Resources
          </Button>
        )}
        <Box sx={styles.headingRow}>
          <Box>
            <Typography component="h2" variant="h6" sx={styles.title}>
              {root.kind}/{root.name}
            </Typography>
            <Typography component="p" variant="body2" sx={styles.subtitle}>
              {root.namespace === '' ? (
                <>
                  {' · '}
                  <Chip component="span" size="small" label="Cluster" title="A cluster-scoped composite resource" sx={styles.scopeChip} />
                </>
              ) : (
                <Box component="span" sx={styles.apiVersion}>
                  {root.apiVersion} · namespace {root.namespace}
                </Box>
              )}
            </Typography>
          </Box>
          <Box sx={styles.actions}>
            <StatusBadge status={root.nodeStatus} stale={root.stale} />
            <CopyCommandButton command={command} state={copyState} onState={setCopyState} />
            {onRefresh && (
              <Button size="small" color="inherit" disabled={refreshing} onClick={onRefresh}>
                Refresh
              </Button>
            )}
          </Box>
        </Box>
        <Box sx={styles.commandBar}>
          <Box component="code" sx={styles.command}>
            {command}
          </Box>
          <Typography component="span" role="status" aria-label="Copy status" sx={styles.copyStatus}>
            {copyState === 'copied' && 'Copied to the clipboard.'}
            {copyState === 'unavailable' && 'The clipboard is not available: select the command and copy it.'}
          </Typography>
        </Box>
      </Box>

      {rootCause ? (
        <Alert component="section" severity={calloutSeverity(rootCause.nodeStatus)} role="alert" aria-label="Root cause" sx={styles.callout}>
          <Box sx={styles.calloutHead}>
            <StatusBadge status={rootCause.nodeStatus} />
            <Typography component="span" variant="overline" sx={styles.calloutLabel}>
              Root cause
            </Typography>
          </Box>
          <Typography component="p" sx={styles.calloutText}>
            <strong>Not Ready.</strong> The deepest resource that is not ready is{' '}
            <strong>
              {rootCause.kind}/{rootCause.name}
            </strong>{' '}
            in namespace <strong>{rootCause.namespace === '' ? '(cluster-scoped)' : rootCause.namespace}</strong>.
          </Typography>
          <ReasonAndMessage reason={rootCause.reason} message={rootCause.message} />
        </Alert>
      ) : root.nodeStatus === 'Ready' ? (
        <Alert component="section" severity="success" role="status" aria-label="Composite resource status" sx={styles.callout}>
          <Box sx={styles.calloutHead}>
            <StatusBadge status="ready" />
          </Box>
          <Typography component="p" sx={styles.calloutText}>
            <strong>Ready.</strong> The composite resource {root.kind}/{root.name} and every resource below it are ready.
          </Typography>
        </Alert>
      ) : (
        // Not Ready, but nothing below needs attention yet: say which of the states that are not callouts the root is in.
        <Alert component="section" severity="info" role="status" aria-label="Composite resource status" sx={styles.callout}>
          <Box sx={styles.calloutHead}>
            <StatusBadge status="unknown" label={root.nodeStatus.toLowerCase()} />
          </Box>
          <Typography component="p" sx={styles.calloutText}>
            {pendingCallout(root)}
          </Typography>
          <ReasonAndMessage reason={root.reason} message={root.message} />
        </Alert>
      )}

      {notices.length > 0 &&
        notices.map((notice) => (
          <Alert key={notice} severity="info" role="status" sx={styles.notice}>
            {notice}
          </Alert>
        ))}

      <Box sx={styles.topology}>
        <MapGraphOverview graph={graph} />
      </Box>

      <Box component="ul" sx={styles.tree} aria-label={`Trace of ${root.kind} ${root.name}`}>
        <TraceNodeItem
          node={root}
          root
          defaultOpen
          rootCausePath={rootCausePath}
          rootCauseId={rootCause?.nodeId ?? null}
          rootCauseStatus={rootCause?.nodeStatus ?? null}
          toggled={toggled}
          onToggle={setToggled}
          nodeHref={nodeHref}
        />
      </Box>
    </Box>
  );
}

/** The composite resource as the CLI names it: a `Cluster` composite without a namespace. */
function rootRef(root: RolledUpNode) {
  return { kind: root.kind, name: root.name, ...(root.namespace === '' ? {} : { namespace: root.namespace }) };
}

/**
 * The button that writes the trace's CLI command to the clipboard, and says
 * what became of it. A clipboard that refuses, as a page on plain HTTP does,
 * is reported next to the command, which stays selected for a manual copy.
 */
function CopyCommandButton({ command, state, onState }: { command: string; state: CopyState; onState: (state: CopyState) => void }) {
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => {
    if (state !== 'copied') {
      return;
    }
    timer.current = setTimeout(() => onState('idle'), COPIED_MS);
    return () => clearTimeout(timer.current);
  }, [state, onState]);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(command);
      onState('copied');
    } catch {
      onState('unavailable');
    }
  };

  return (
    <Button
      size="small"
      color="inherit"
      aria-label={`Copy the command: ${command}`}
      title={`Copy to the clipboard: ${command}`}
      onClick={() => void copy()}
    >
      {state === 'copied' ? 'Copied' : 'Copy CLI'}
    </Button>
  );
}

/** The reason and message of a node on a line of their own, when it has either. */
function ReasonAndMessage({ reason, message }: { reason: string | undefined; message: string | undefined }) {
  if (reason === undefined && message === undefined) {
    return null;
  }
  return (
    <Box component="code" sx={styles.codeBox}>
      {reason}
      {reason !== undefined && message !== undefined ? ': ' : ''}
      {message}
    </Box>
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
  /** The nine-state status that makes the root cause the root cause; null when the trace has none. It colours the guide lines along the path. */
  rootCauseStatus: NodeStatus | null;
  toggled: Readonly<Record<string, boolean>>;
  onToggle: (update: (previous: Readonly<Record<string, boolean>>) => Readonly<Record<string, boolean>>) => void;
  nodeHref: (node: RolledUpNode) => string;
}

/** One node of the tree: its card, why it is not ready, its events and, when open, its children. */
function TraceNodeItem({
  node,
  root = false,
  defaultOpen,
  rootCausePath,
  rootCauseId,
  rootCauseStatus,
  toggled,
  onToggle,
  nodeHref,
}: TraceNodeItemProps) {
  const theme = useTheme();
  const isLeaf = node.children.length === 0;
  const expanded = toggled[node.id] ?? defaultOpen;
  // Every event of the node, Normal and Warning alike, the most recent first.
  const events = useMemo(() => sortEventsNewestFirst(node.events), [node.events]);
  const isRootCause = node.id === rootCauseId;
  const onRootCausePath = rootCausePath.has(node.id);
  // The guide lines along the root cause path take the colour of the root cause's status; every other line is the theme's divider.
  const guide = onRootCausePath && rootCauseStatus ? statusInk(theme, rootCauseStatus) : theme.palette.divider;
  const connector = { ...styles.connector, backgroundColor: guide };
  const children = { ...styles.children, borderLeftColor: guide };
  // The node's own reason and message are shown by an event callout when an event carries the same text.
  const shownByEvent = node.events.some(
    (event) => (event.reason ?? event.type ?? 'Warning') === node.reason && (event.message ?? event.reason) === node.message
  );
  const detail =
    isFailingStatus(node.ownStatus) && !shownByEvent && (node.reason !== undefined || node.message !== undefined)
      ? `${node.reason ?? ''}${node.reason !== undefined && node.message !== undefined ? ': ' : ''}${node.message ?? ''}`
      : null;
  const ink = statusInk(theme, node.nodeStatus);
  const name = `${node.kind}/${node.name}`;

  return (
    <Box component="li" sx={styles.item} data-node-id={node.id} data-status={node.nodeStatus}>
      {!root && <Box aria-hidden="true" sx={connector} />}
      <Box sx={styles.itemBody}>
        {/* The root cause's card takes a tint and a border in its status colour; its badges keep their own. */}
        <Paper
          variant="outlined"
          className="xpt-node-card"
          sx={{
            ...styles.nodeCard,
            ...(isRootCause
              ? {
                  borderColor: alpha(ink, 0.6),
                  backgroundColor: alpha(ink, theme.palette.mode === 'dark' ? 0.16 : 0.08),
                }
              : {}),
          }}
        >
          <Box sx={styles.nodeRow}>
            {isLeaf ? (
              <Box aria-hidden="true" sx={styles.toggleSpacer} />
            ) : (
              <Button
                size="small"
                color="inherit"
                sx={styles.toggle}
                aria-expanded={expanded}
                aria-label={`${expanded ? 'Collapse' : 'Expand'} ${node.kind} ${node.name}`}
                onClick={() => onToggle((previous) => ({ ...previous, [node.id]: !(previous[node.id] ?? defaultOpen) }))}
              >
                <Chevron direction={expanded ? 'down' : 'right'} />
              </Button>
            )}
            <Box component="strong" sx={styles.name}>
              {/* A real link, so the browser's own open in a new tab and open in a new window work on it. */}
              {node.presence === 'present' ? (
                <Link href={nodeHref(node)} aria-label={`Open ${node.kind} ${node.name} in Headlamp`} sx={styles.nameLink}>
                  {name}
                </Link>
              ) : (
                name
              )}
            </Box>
            {node.namespace === '' ? (
              <Chip component="span" size="small" label="Cluster" title="A cluster-scoped resource" sx={styles.scopeChip} />
            ) : (
              <MonoBadge muted>namespace {node.namespace}</MonoBadge>
            )}
            <StatusBadge status={node.nodeStatus} stale={node.stale} />
            {node.nodeStatus !== node.ownNodeStatus && (
              <Box component="span" sx={styles.own} title="The status of this resource's own object; the badge is rolled up from its children">
                own: {node.ownNodeStatus}
              </Box>
            )}
            <ConditionChip name="Ready" status={node.ready} />
            <ConditionChip name="Synced" status={node.synced} />
            {isRootCause && (
              <Chip
                component="span"
                size="small"
                label="Root cause"
                sx={{
                  fontFamily: fontSans,
                  fontWeight: 600,
                  fontSize: 11,
                  letterSpacing: '0.04em',
                  textTransform: 'uppercase',
                  color: ink,
                  backgroundColor: alpha(ink, theme.palette.mode === 'dark' ? 0.2 : 0.14),
                  borderColor: alpha(ink, 0.45),
                }}
              />
            )}
          </Box>
          {detail !== null && (
            <Box component="code" sx={styles.codeBox}>
              {detail}
            </Box>
          )}
          {events.length > 0 && (
            <Box component="ul" sx={styles.events} aria-label={`Events of ${node.kind} ${node.name}`}>
              {events.map((event, index) => (
                <EventItem key={`${event.metadata.name ?? 'event'}-${index}`} event={event} />
              ))}
            </Box>
          )}
        </Paper>
        {expanded && node.children.length > 0 && (
          <Box component="ul" sx={children}>
            {node.children.map((child) => (
              <TraceNodeItem
                key={child.id}
                node={child}
                defaultOpen={rootCausePath.has(child.id)}
                rootCausePath={rootCausePath}
                rootCauseId={rootCauseId}
                rootCauseStatus={rootCauseStatus}
                toggled={toggled}
                onToggle={onToggle}
                nodeHref={nodeHref}
              />
            ))}
          </Box>
        )}
      </Box>
    </Box>
  );
}

/** One event of a node: its type as a chip, then its reason, message and, when it repeated, how many times. */
function EventItem({ event }: { event: K8sEvent }) {
  const type = event.type ?? 'Normal';
  return (
    <Box component="li" sx={styles.event}>
      <Chip component="span" size="small" variant="outlined" label={type} color={type === 'Warning' ? 'warning' : 'default'} sx={styles.eventType} />
      {event.reason && <Box component="span" sx={styles.eventReason}>{event.reason}</Box>}
      {event.message && <span>: {event.message}</span>}
      {event.count !== undefined && event.count > 1 && <span> ×{event.count}</span>}
    </Box>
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

/** The severity of MUI's `Alert` that explains a status: its icon and tint, while the badge beside it names the status itself. */
function calloutSeverity(status: NodeStatus): 'error' | 'warning' | 'info' | 'success' {
  switch (status) {
    case 'Failing':
      return 'error';
    case 'Missing':
    case 'Forbidden':
    case 'Stuck':
      return 'warning';
    case 'Ready':
      return 'success';
    default:
      return 'info';
  }
}

/** The live trace page: reads the route, loads the trace of the composite resource it names through `useTrace`, and renders `TraceView`. */
export function TracePage({ lib, match, fetcher }: TracePageProps) {
  // A hook of Headlamp's router, called on every render like any hook: the
  // library does not change between the renders of a page.
  const hookParams = lib.ReactRouter?.useParams?.();
  const params = useMemo(() => traceRouteParams(hookParams, match?.params), [hookParams, match?.params]);
  const target = useMemo(() => traceTargetOf(params), [params]);

  if (!target) {
    return (
      <Typography component="p" role="status" sx={styles.message}>
        Crossplane Trace: open a composite resource in the list to see its trace.
      </Typography>
    );
  }
  // Keyed by the route, so that another composite resource starts from its own loading state and tree.
  return <LiveTrace key={refId({ ...target, namespace: target.namespace ?? '' })} lib={lib} target={target} fetcher={fetcher} />;
}

interface LiveTraceProps {
  /** Headlamp's library, which gives the page its back button and node links through its router; unused outside Headlamp. */
  lib: HeadlampPluginLib;
  target: TraceTarget;
  /** Reads the trace; Headlamp's `ApiProxy` when absent. */
  fetcher: TraceFetcher | undefined;
}

/** The trace of `target` as `useTrace` reads it: a skeleton, an alert with Retry, or `TraceView` with Refresh. */
function LiveTrace({ lib, target, fetcher }: LiveTraceProps) {
  // The plugin's setting: the stuck threshold every node's status is evaluated with, as the list does.
  const settings = useCrossplaneSettings();
  const trace = useTrace(target, {
    ...(fetcher === undefined ? {} : { fetcher }),
    stuckThresholdMs: stuckThresholdMs(settings),
  });

  switch (trace.status) {
    case 'loading':
      return <TraceSkeleton target={trace.target} />;
    case 'not-found':
    case 'error':
      return <TraceAlert state={trace} onRetry={trace.refresh} />;
    case 'unavailable':
      // Nothing can reach a cluster from here, so asking again would change nothing: there is no Retry.
      return (
        <Alert severity="error" role="alert" sx={styles.message}>
          {trace.message}
        </Alert>
      );
    case 'loaded': {
      const router = lib.ReactRouter;
      // Inside Headlamp the back button and the node links go through its router; elsewhere the view stands on its own.
      return router ? (
        <NavigatingTraceView trace={trace.trace} lib={{ ...lib, ReactRouter: router }} onRefresh={trace.refresh} refreshing={trace.loading} />
      ) : (
        <TraceView trace={trace.trace} onRefresh={trace.refresh} refreshing={trace.loading} />
      );
    }
    default:
      // `'idle'`: the hook has a target here, so it never reports one.
      return null;
  }
}

/**
 * The page while the first trace of `target` is read: a status that says
 * what is loading, above skeletons in the shape of `TraceView`: a title, a
 * subtitle, the callout, the topology diagram and the first tree cards.
 */
function TraceSkeleton({ target }: { target: TraceTarget }) {
  return (
    <Box component="section" aria-busy="true" sx={styles.view}>
      <Typography component="p" role="status" sx={styles.loadingMessage}>
        Loading the trace of {target.kind} {target.name}…
      </Typography>
      <Box aria-hidden="true" sx={styles.skeleton}>
        <Skeleton variant="rounded" width={260} height={32} />
        <Skeleton variant="text" width={320} height={20} />
        <Skeleton variant="rounded" height={72} />
        <Skeleton variant="rounded" height={140} />
        <Skeleton variant="rounded" height={40} />
        <Skeleton variant="rounded" height={40} sx={styles.skeletonChild} />
      </Box>
    </Box>
  );
}

/** Why the composite resource of `state` has no trace: the API answered 404 for it, or it could not be read. */
type TraceFailure = Extract<UseTraceState, { status: 'not-found' | 'error' }>;

/** Why the composite resource of `state` has no trace, with a Retry button that reads it again. */
function TraceAlert({ state, onRetry }: { state: TraceFailure; onRetry: () => void }) {
  const { target } = state;
  const where = target.namespace === undefined ? 'in the cluster' : `in namespace ${target.namespace}`;
  return (
    <Alert
      severity={state.status === 'not-found' ? 'warning' : 'error'}
      role="alert"
      action={
        <Button color="inherit" size="small" onClick={onRetry}>
          Retry
        </Button>
      }
      sx={styles.message}
    >
      {state.status === 'not-found'
        ? `${target.kind} ${target.name} was not found ${where} (${target.apiVersion}).`
        : `Could not load the trace of ${target.kind} ${target.name}: ${state.message}`}
    </Alert>
  );
}

/** The trace view with its back button wired to Headlamp's router, and its nodes linking to their pages in the cluster the page is open on. Rendered only inside Headlamp, where the router exists. */
function NavigatingTraceView({
  trace,
  lib,
  onRefresh,
  refreshing,
}: {
  trace: TraceRollup;
  lib: HeadlampPluginLib & { ReactRouter: HeadlampRouter };
  onRefresh: () => void;
  refreshing: boolean;
}) {
  const history = lib.ReactRouter.useHistory();
  return (
    <TraceView
      trace={trace}
      onBack={() => history.push(clusterPath(lib, LIST_PATH))}
      onRefresh={onRefresh}
      refreshing={refreshing}
      nodeHref={(node) => clusterPath(lib, detailRouteOf(node))}
    />
  );
}

/** Where a node card's toggle sits from the left of the card, in CSS pixels: its 1px border, 8px of padding and half of its 22px width. */
const TOGGLE_CENTRE = 20;

const styles = {
  view: { fontFamily: fontSans, fontVariantNumeric: 'tabular-nums', color: 'text.primary', fontSize: 14, p: '20px', maxWidth: 1100 },
  // A message of the page that stands alone, outside the view's card.
  message: { fontFamily: fontSans, p: 12 },
  // What the page says while the trace is read, above the skeletons.
  loadingMessage: { fontFamily: fontSans, p: 12, paddingBottom: 0 },
  // The skeletons of the loading page, stacked like the parts of `TraceView`.
  skeleton: { display: 'flex', flexDirection: 'column', gap: 1.5, padding: 12 },
  // The card of a node below the root, indented like the tree's children.
  skeletonChild: { width: '60%', marginLeft: TOGGLE_CENTRE - 1 },
  header: { margin: '0 0 16px' },
  back: { fontFamily: fontSans, fontWeight: 600, borderRadius: 9999, marginBottom: 12 },
  headingRow: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: '8px 16px' },
  title: { margin: 0, fontSize: 22, fontWeight: 650, lineHeight: 1.25, letterSpacing: '-0.02em', textWrap: 'balance' },
  subtitle: { margin: '4px 0 0' },
  apiVersion: { fontFamily: fontMono, fontSize: 12, color: 'text.secondary' },
  scopeChip: { fontFamily: fontMono, fontSize: 11, fontWeight: 600, height: 20, '& .MuiChip-label': { px: 1 } },
  // The status of the composite, and what the user can do about it: copy the CLI command, ask again.
  actions: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 0.75 },
  // The CLI command that reproduces the trace, to select and copy when the clipboard refuses.
  commandBar: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '4px 12px', marginTop: 8 },
  command: { fontFamily: fontMono, fontSize: 12, color: 'text.secondary', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' },
  copyStatus: { margin: 0, fontSize: 12, color: 'text.secondary' },
  callout: { marginBottom: 12, alignItems: 'flex-start', '& .MuiAlert-message': { width: '100%' } },
  calloutHead: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '6px 10px', marginBottom: 6 },
  // The tracked label that names the callout, next to its badge.
  calloutLabel: { color: 'text.secondary', fontSize: 11, fontWeight: 600, letterSpacing: '0.06em', lineHeight: '16px' },
  calloutText: { margin: 0 },
  codeBox: {
    fontFamily: fontMono,
    display: 'block',
    margin: '8px 0 0',
    padding: '6px 10px',
    border: '1px solid',
    borderColor: 'divider',
    borderRadius: 1,
    backgroundColor: (theme: Theme) => alpha(theme.palette.text.primary, theme.palette.mode === 'dark' ? 0.1 : 0.04),
    fontSize: 12,
    lineHeight: '18px',
    whiteSpace: 'pre-wrap',
    overflowWrap: 'anywhere',
  },
  notice: { marginBottom: 12 },
  // The topology diagram, spaced from the tree below it.
  topology: { marginBottom: 16 },
  tree: { listStyle: 'none', margin: 0, padding: 0 },
  // Each item is a connector followed by the node's card and, below it, its children.
  item: { display: 'flex', margin: 0, padding: 0 },
  // Meets the centre of the card's first line: its 1px border, 10px of padding and half of a 20px line.
  connector: { width: 12, height: 1, marginTop: 21, flexShrink: 0 },
  itemBody: { flex: 1, minWidth: 0 },
  nodeCard: { borderRadius: 2, overflow: 'hidden' },
  nodeRow: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '6px 10px', padding: '10px 12px 10px 8px', minHeight: 40, boxSizing: 'border-box' },
  toggle: { padding: 0, width: 22, height: 22, minWidth: 22, borderRadius: 1, border: '1px solid', borderColor: 'divider', color: 'text.secondary', '&:hover': { backgroundColor: 'transparent' } },
  toggleSpacer: { display: 'inline-block', width: 22, flexShrink: 0 },
  name: { fontFamily: fontMono, fontSize: 13, fontWeight: 600, whiteSpace: 'nowrap' },
  nameLink: { fontFamily: fontMono, fontWeight: 600, color: 'text.primary' },
  own: { fontFamily: fontMono, fontSize: 12, color: 'text.secondary', whiteSpace: 'nowrap' },
  // The children's list drops its guide from the centre of the parent's toggle: 1px border, 8px padding, 11px.
  children: { listStyle: 'none', margin: `8px 0 0 ${TOGGLE_CENTRE - 1}px`, padding: 0, borderLeft: '1px solid' },
  events: { margin: '0 12px 10px 40px', padding: '6px 10px', listStyle: 'none', border: '1px solid', borderColor: 'divider', borderRadius: 1, fontSize: 12, lineHeight: '18px', overflowWrap: 'anywhere' },
  event: { display: 'flex', flexWrap: 'wrap', alignItems: 'baseline', gap: '0 6px', margin: 0, '& + &': { marginTop: 2 } },
  eventType: { fontFamily: fontSans, fontWeight: 600, fontSize: 11, height: 18 },
  eventReason: { fontFamily: fontMono, fontWeight: 600 },
} satisfies Record<string, unknown>;
