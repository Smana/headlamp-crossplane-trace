import { useMemo, type ReactElement, type ReactNode } from 'react';
import { Link as RouterLink, useHistory, useLocation } from 'react-router-dom';
import { Alert, Box, Button, Chip, GlobalStyles, Link, Skeleton, Table, TableBody, TableCell, TableContainer, TableHead, TableRow, TextField, Typography } from '@mui/material';
import { alpha, useTheme, type Theme } from '@mui/material/styles';
import type { ObjectCache } from '../data/cache';
import {
  sortRowsWorstFirst,
  useCompositeResources,
  type CompositeResourceRow,
  type ListAdapter,
} from '../data/useCompositeResources';
import type { SkippedDefinition } from '../trace/discover';
import type { NodeStatus } from '../trace/status';
import type { K8sCondition, K8sObject } from '../trace/types';
import { stuckThresholdMs as thresholdMsOf, useCrossplaneSettings } from '../integrations/settings';
import { STATUSES_WORST_FIRST, StatusBadge, StatusIcon, statusInk } from '../ui/StatusBadge';
import { fontMono, fontSans } from '../ui/theme';
import { clusterPath, currentCluster, traceRouteOf, type HeadlampPluginLib } from './headlamp';
import { traceRoute, type TraceTarget } from './rows';

/**
 * The composite resource list.
 *
 * `CompositeResourceListView` is the presentational part: it renders the rows
 * it is given, so Storybook and tests use it directly. Its filters live in the
 * URL query, read and written through React Router, which is why the view is
 * rendered inside Headlamp's router (or a `MemoryRouter` in a story or a test).
 * `CompositeResourceList` is the live wrapper for Headlamp: it reads the rows
 * through `useCompositeResources` and links each one to the trace route, whose
 * page is in `./trace`.
 *
 * Every colour comes from Headlamp's MUI theme, so the list reads in light and
 * dark mode alike; no colour is spelled in this file.
 */

export interface CompositeResourceListViewProps {
  /** One row per composite resource, in any order: the worst statuses are shown first. */
  rows: readonly CompositeResourceRow[];
  /** The `LegacyCluster` definitions whose composites are not listed; the list names them. */
  skippedLegacyCluster?: readonly SkippedDefinition[];
  /** Whether the rows are still loading: the list shows a skeleton. */
  loading?: boolean;
  /** Why the list could not be read, when part of it could not: shown with a Retry button. */
  error?: string | undefined;
  /** Asks for the rows again. */
  onRetry?: () => void;
  /** Where a row's name leads: the trace route of its composite. The route without a cluster prefix by default; the live wrapper adds Headlamp's. */
  rowHref?: (row: CompositeResourceRow) => string;
  /** The clock the Age column reads; `Date.now` by default. */
  now?: () => number;
  /**
   * Whether to leave out `Ready` composites while the URL names no status to
   * show; the plugin's setting through the live wrapper. A status filter of
   * the URL, `Ready` included, shows what it asks for.
   */
  hideReadyByDefault?: boolean;
}

/** The columns of the table, in order. */
const COLUMNS = ['Kind', 'Namespace', 'Name', 'Status', 'Synced / Ready', 'Message', 'Age'] as const;

/** The composite resources the list shows, sorted worst first, with the filter of the page's URL applied. */
export function CompositeResourceListView({
  rows,
  skippedLegacyCluster = [],
  loading = false,
  error,
  onRetry,
  rowHref = (row) => traceRoute(row),
  now = Date.now,
  hideReadyByDefault = false,
}: CompositeResourceListViewProps) {
  const location = useLocation();
  const history = useHistory();
  const filter = useMemo(() => parseListFilter(location.search), [location.search]);
  const sorted = useMemo(() => sortRowsWorstFirst(rows), [rows]);
  const kinds = useMemo(() => distinctSorted(rows.map((row) => row.kind)), [rows]);
  const namespaces = useMemo(() => distinctSorted(rows.map((row) => row.namespace)), [rows]);
  // Ready composites are hidden by the setting only while the URL names no status: a filter that asks for them shows them.
  const hidingReady = hideReadyByDefault && filter.statuses.length === 0;
  const shown = useMemo(
    () => sorted.filter((row) => !(hidingReady && row.status.status === 'Ready') && matchesListFilter(row, filter)),
    [sorted, filter, hidingReady]
  );
  const counts = useMemo(() => countByStatus(sorted), [sorted]);
  const hiddenReady = hidingReady ? counts.Ready : 0;
  const filtered = !sameListFilter(filter, NO_FILTER);

  // The URL is the one place the filter lives: writing it is how the view changes it, and
  // Back is how the user undoes it. Typing replaces the entry instead of adding one per keystroke.
  const write = (next: ListFilter, replace = false) => {
    const search = listFilterSearch(next);
    if (search === location.search) {
      return;
    }
    const target = { pathname: location.pathname, search };
    if (replace) {
      history.replace(target);
    } else {
      history.push(target);
    }
  };
  const at = now();

  return (
    <Box component="section" sx={styles.view} aria-labelledby={HEADING_ID}>
      <ViewStyles />
      <Box component="header" sx={styles.header}>
        <Box>
          <Typography component="h2" id={HEADING_ID} variant="h6" sx={styles.title}>
            Crossplane Composite Resources
          </Typography>
          <Typography component="p" variant="body2" sx={styles.subtitle}>
            Discovered dynamically across Crossplane v2 XRDs
          </Typography>
        </Box>
        {/* Each chip is a toggle: it narrows the list to the rows of its status, and clicking it again widens the list back. */}
        <Box role="group" aria-label="Composite resources by status" sx={styles.summary}>
          <ToggleChip
            pressed={!filtered}
            onClick={() => write(NO_FILTER)}
            title={filtered ? 'Show every composite resource' : undefined}
            label={`Total ${sorted.length}`}
          />
          {STATUSES_WORST_FIRST.filter((status) => counts[status] > 0 || filter.statuses.includes(status)).map((status) => (
            <StatusFilterChip key={status} status={status} count={counts[status]} filter={filter} onChange={write} />
          ))}
        </Box>
      </Box>
      {hiddenReady > 0 && (
        // The setting hides rows the user may not know about: say how many, and offer to show them.
        <Alert
          severity="info"
          role="status"
          action={
            <Button color="inherit" size="small" onClick={() => write({ ...filter, statuses: [...STATUSES_WORST_FIRST] })}>
              Show Ready
            </Button>
          }
          sx={styles.notice}
        >
          {hiddenReady} Ready {plural(hiddenReady, 'composite resource is', 'composite resources are')} hidden by the plugin setting.
        </Alert>
      )}
      {skippedLegacyCluster.length > 0 && (
        <Alert severity="info" role="status" sx={styles.notice}>
          Not traced: the {plural(skippedLegacyCluster.length, 'definition', 'definitions')} {listNames(skippedLegacyCluster.map(skippedName))}{' '}
          {plural(skippedLegacyCluster.length, 'has', 'have')} scope <code>LegacyCluster</code>, which this plugin does not trace, so{' '}
          {plural(skippedLegacyCluster.length, 'its', 'their')} composite resources are not listed.
        </Alert>
      )}
      {error !== undefined && (
        <Alert
          severity="error"
          action={
            onRetry && (
              <Button color="inherit" size="small" onClick={onRetry}>
                Retry
              </Button>
            )
          }
          sx={styles.notice}
        >
          Could not load composite resources: {error}
        </Alert>
      )}
      <Box sx={styles.card}>
        {sorted.length > 0 && (
          <Box component="form" role="search" aria-label="Filter composite resources" onSubmit={(event) => event.preventDefault()} sx={styles.toolbar}>
            <TextField
              type="search"
              size="small"
              label="Search"
              placeholder="Search by name, kind, namespace, reason or message…"
              value={filter.query}
              onChange={(event) => write({ ...filter, query: event.target.value }, true)}
              sx={styles.search}
            />
            {/* The label is shrunk even at `value=""`: the native select would otherwise draw "All kinds" over the label (seen on Headlamp 0.45). */}
            <TextField
              select
              SelectProps={{ native: true }}
              size="small"
              label="Kind"
              InputLabelProps={{ shrink: true }}
              value={filter.kind}
              onChange={(event) => write({ ...filter, kind: event.target.value })}
              sx={styles.select}
            >
              <option value="">All kinds</option>
              {filter.kind !== '' && !kinds.includes(filter.kind) && <option value={filter.kind}>{filter.kind}</option>}
              {kinds.map((value) => (
                <option key={value} value={value}>
                  {value}
                </option>
              ))}
            </TextField>
            <TextField
              select
              SelectProps={{ native: true }}
              size="small"
              label="Namespace"
              InputLabelProps={{ shrink: true }}
              value={filter.namespace}
              onChange={(event) => write({ ...filter, namespace: event.target.value })}
              sx={styles.select}
            >
              <option value="">All namespaces</option>
              {filter.namespace !== '' && !namespaces.includes(filter.namespace) && <option value={filter.namespace}>{filter.namespace}</option>}
              {namespaces.map((value) => (
                <option key={value} value={value}>
                  {value}
                </option>
              ))}
            </TextField>
            {(filtered || hiddenReady > 0) && (
              <>
                <Typography component="span" variant="body2" aria-live="polite" sx={styles.counter}>
                  Showing {shown.length} of {sorted.length}
                </Typography>
                {filtered && (
                  <Button size="small" onClick={() => write(NO_FILTER)}>
                    Clear filters
                  </Button>
                )}
              </>
            )}
          </Box>
        )}
        {(sorted.length > 0 || loading) && (
        <TableContainer>
          <Table size="small" sx={styles.table} aria-label="Composite resources">
            <TableHead>
              <TableRow>
                {COLUMNS.map((column) => (
                  <TableCell key={column} sx={styles.head}>
                    {column}
                  </TableCell>
                ))}
              </TableRow>
            </TableHead>
            <TableBody>
              {loading && sorted.length === 0
                ? Array.from({ length: 4 }, (_, index) => (
                    <TableRow key={index}>
                      {COLUMNS.map((column) => (
                        <TableCell key={column}>
                          <Skeleton aria-hidden="true" variant="text" animation="wave" sx={styles.skeleton} />
                        </TableCell>
                      ))}
                    </TableRow>
                  ))
                : shown.map((row) => <CompositeResourceListRow key={row.id} row={row} href={rowHref(row)} at={at} />)}
            </TableBody>
          </Table>
        </TableContainer>
        )}
        {loading && sorted.length === 0 && (
          <Typography component="p" role="status" sx={styles.empty}>
            Loading composite resources…
          </Typography>
        )}
        {!loading && error === undefined && sorted.length === 0 && (
          <Typography component="p" sx={styles.empty}>
            No composite resources found.
          </Typography>
        )}
        {!loading && sorted.length > 0 && shown.length === 0 && (
          // Rows exist but none is shown: offer to clear the filter, or to show the Ready ones the setting hides,
          // not the message of a cluster without composites.
          <Box sx={styles.emptyFilter}>
            <Typography component="p" sx={styles.emptyText}>
              {filtered ? 'No composite resources match the current filters.' : 'Every composite resource is Ready, and hidden by the plugin setting.'}
            </Typography>
            <Button size="small" onClick={() => write(filtered ? NO_FILTER : { ...filter, statuses: [...STATUSES_WORST_FIRST] })}>
              {filtered ? 'Clear filters' : 'Show Ready'}
            </Button>
          </Box>
        )}
      </Box>
    </Box>
  );
}

/** The id of the list's heading, for `aria-labelledby`. */
const HEADING_ID = 'crossplane-composite-resources';

/**
 * The filter of the list, kept in the URL query: `q` (text), `kind`,
 * `namespace` and `status` (several, comma-separated). `NO_FILTER` shows every row.
 */
export interface ListFilter {
  /** Matched, case-insensitively, against the name, kind, namespace, reason and message of a row. */
  query: string;
  /** An exact kind, or empty for every kind. */
  kind: string;
  /** An exact namespace, or empty for every namespace. */
  namespace: string;
  /** The statuses to show: empty for every status. */
  statuses: readonly NodeStatus[];
}

export const NO_FILTER: ListFilter = { query: '', kind: '', namespace: '', statuses: [] };

/** The `status` values of v0.1 URLs, mapped onto the model. */
const LEGACY_STATUS_PARAMS: Record<string, NodeStatus> = { 'not-readable': 'Forbidden', missing: 'Missing', failing: 'Failing', unknown: 'Unknown', ready: 'Ready' };

/** A `status` value of the URL as a model status, whatever its case; `undefined` when it names none. */
export function statusParam(value: string): NodeStatus | undefined {
  const key = value.trim().toLowerCase();
  const legacy = LEGACY_STATUS_PARAMS[key];
  if (legacy) {
    return legacy;
  }
  return STATUSES_WORST_FIRST.find((status) => status.toLowerCase() === key);
}

/** The filter a URL query spells. Unknown statuses are dropped; everything absent is empty. */
export function parseListFilter(search: string): ListFilter {
  const params = new URLSearchParams(search.startsWith('?') ? search.slice(1) : search);
  const statuses = (params.get('status') ?? '')
    .split(',')
    .map(statusParam)
    .filter((status): status is NodeStatus => status !== undefined);
  return { query: params.get('q') ?? '', kind: params.get('kind') ?? '', namespace: params.get('namespace') ?? '', statuses: [...new Set(statuses)] };
}

/** The query of `filter`: empty when it shows every row. Starts with `?` otherwise. */
export function listFilterSearch(filter: ListFilter): string {
  const params = new URLSearchParams();
  if (filter.query !== '') {
    params.set('q', filter.query);
  }
  if (filter.kind !== '') {
    params.set('kind', filter.kind);
  }
  if (filter.namespace !== '') {
    params.set('namespace', filter.namespace);
  }
  if (filter.statuses.length > 0) {
    params.set('status', [...filter.statuses].sort((a, b) => STATUSES_WORST_FIRST.indexOf(a) - STATUSES_WORST_FIRST.indexOf(b)).join(','));
  }
  const search = params.toString();
  return search === '' ? '' : `?${search}`;
}

/** Whether two filters show the same rows. */
export function sameListFilter(a: ListFilter, b: ListFilter): boolean {
  return listFilterSearch(a) === listFilterSearch(b);
}

/** `filter` with `status` added when it is not selected, and removed when it is. */
export function toggleListStatus(filter: ListFilter, status: NodeStatus): ListFilter {
  const statuses = filter.statuses.includes(status) ? filter.statuses.filter((selected) => selected !== status) : [...filter.statuses, status];
  return { ...filter, statuses };
}

/** Whether a row passes `filter`: every field of the filter must accept it. */
export function matchesListFilter(row: CompositeResourceRow, filter: ListFilter): boolean {
  if (filter.kind !== '' && row.kind !== filter.kind) {
    return false;
  }
  if (filter.namespace !== '' && row.namespace !== filter.namespace) {
    return false;
  }
  if (filter.statuses.length > 0 && !filter.statuses.includes(row.status.status)) {
    return false;
  }
  if (filter.query !== '') {
    const query = filter.query.toLowerCase();
    const haystack = [row.name, row.kind, row.namespace, row.status.reason ?? '', row.status.message ?? ''].join(' ').toLowerCase();
    if (!haystack.includes(query)) {
      return false;
    }
  }
  return true;
}

/** How many rows have each status. */
function countByStatus(rows: readonly CompositeResourceRow[]): Record<NodeStatus, number> {
  const counts = Object.fromEntries(STATUSES_WORST_FIRST.map((status) => [status, 0])) as Record<NodeStatus, number>;
  for (const row of rows) {
    counts[row.status.status] += 1;
  }
  return counts;
}

/** The values that are not empty, each once, in code point order. */
function distinctSorted(values: readonly string[]): string[] {
  return [...new Set(values.filter((value) => value !== ''))].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/** Names joined for a sentence: `a`, `a and b`, or `a, b and c`. */
export function listNames(names: readonly string[]): string {
  if (names.length <= 1) {
    return names.join('');
  }
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

/** `one` for one, `many` otherwise. */
function plural(count: number, one: string, many: string): string {
  return count === 1 ? one : many;
}

/** How long ago an RFC 3339 timestamp was, in the units kubectl uses; `—` when it is absent or unparseable. */
export function ageOf(timestamp: string | undefined, now: number): string {
  const at = timestamp === undefined ? Number.NaN : Date.parse(timestamp);
  if (Number.isNaN(at) || at > now) {
    return '—';
  }
  const seconds = Math.floor((now - at) / 1000);
  if (seconds < 60) {
    return `${seconds}s`;
  }
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) {
    return `${minutes}m`;
  }
  const hours = Math.floor(minutes / 60);
  if (hours < 24) {
    return `${hours}h`;
  }
  const days = Math.floor(hours / 24);
  return days < 365 ? `${days}d` : `${Math.floor(days / 365)}y`;
}

/** The `Synced` and `Ready` conditions of a composite, as the list shows them. */
export function rowConditions(object: K8sObject): { synced: K8sCondition | undefined; ready: K8sCondition | undefined } {
  const conditions = object.status?.conditions ?? [];
  return {
    synced: conditions.find((condition) => condition.type === 'Synced'),
    ready: conditions.find((condition) => condition.type === 'Ready'),
  };
}

/** The name of a skipped definition: its kind and group where the definition names them. */
function skippedName(definition: SkippedDefinition): string {
  const kind = definition.kind === undefined ? '' : ` (${definition.kind}${definition.group === undefined ? '' : ` in ${definition.group}`})`;
  return `${definition.name}${kind}`;
}

/**
 * One status chip of the header as a toggle: pressed while its status is
 * selected. The chip keeps the badge's icon, so the chip is never told by
 * colour alone.
 */
function StatusFilterChip({ status, count, filter, onChange }: { status: NodeStatus; count: number; filter: ListFilter; onChange: (next: ListFilter) => void }) {
  const pressed = filter.statuses.includes(status);
  return (
    <ToggleChip
      pressed={pressed}
      onClick={() => onChange(toggleListStatus(filter, status))}
      title={pressed ? `Stop showing only ${status.toLowerCase()} composite resources` : `Show only ${status.toLowerCase()} composite resources`}
      label={`${count} ${status}`}
      icon={<StatusIcon status={status} size={13} />}
      ink={(theme) => statusInk(theme, status)}
    />
  );
}

/** A chip of the header as a toggle button, drawn with MUI's `Chip`: the status colour while pressed, the theme's outline otherwise. */
function ToggleChip({ pressed, onClick, title, label, icon, ink }: { pressed: boolean; onClick: () => void; title: string | undefined; label: string; icon?: ReactElement; ink?: (theme: Theme) => string }) {
  const theme = useTheme();
  const color = ink?.(theme) ?? theme.palette.text.primary;
  return (
    <Chip
      aria-pressed={pressed}
      title={title}
      label={label}
      icon={icon}
      onClick={onClick}
      clickable
      component="button"
      type="button"
      sx={{
        fontFamily: fontSans,
        fontSize: 12,
        fontWeight: 600,
        fontVariantNumeric: 'tabular-nums',
        color: pressed ? color : theme.palette.text.primary,
        backgroundColor: pressed ? alpha(color, theme.palette.mode === 'dark' ? 0.18 : 0.12) : 'transparent',
        borderColor: pressed ? alpha(color, 0.45) : 'divider',
        '& .MuiChip-icon': { color: pressed ? color : theme.palette.text.secondary },
      }}
    />
  );
}

function CompositeResourceListRow({ row, href, at }: { row: CompositeResourceRow; href: string; at: number }) {
  const { synced, ready } = rowConditions(row.object);
  const detail = row.status.message ?? row.status.reason;
  return (
    <TableRow sx={styles.row}>
      <TableCell sx={styles.cell}>
        <MonoBadge>{row.kind}</MonoBadge>
      </TableCell>
      <TableCell sx={styles.cell}>
        <MonoBadge muted>{row.namespace === '' ? '—' : row.namespace}</MonoBadge>
      </TableCell>
      <TableCell sx={styles.cell}>
        {/* A real link, so the browser's own open in a new tab and open in a new window work on it. */}
        <Link component={RouterLink} to={href} aria-label={`Trace ${row.kind} ${row.name} in namespace ${row.namespace}`} sx={styles.name}>
          {row.name}
        </Link>
      </TableCell>
      <TableCell sx={styles.cell}>
        <StatusBadge status={row.status.status} stale={row.status.stale} />
      </TableCell>
      <TableCell sx={styles.cell}>
        <ConditionChip name="Synced" condition={synced} />
        <ConditionChip name="Ready" condition={ready} />
      </TableCell>
      <TableCell sx={styles.detail} title={detail}>
        {detail ?? '—'}
      </TableCell>
      <TableCell sx={styles.cell}>{ageOf(row.object.metadata.creationTimestamp, at)}</TableCell>
    </TableRow>
  );
}

/** A monospace badge for an identifier: a kind or a namespace. */
export function MonoBadge({ children, muted = false }: { children: ReactNode; muted?: boolean }) {
  const theme = useTheme();
  return (
    <Box
      component="span"
      sx={{
        fontFamily: fontMono,
        display: 'inline-block',
        padding: '1px 7px',
        borderRadius: 6,
        border: '1px solid',
        borderColor: 'divider',
        backgroundColor: alpha(theme.palette.text.primary, muted ? 0 : 0.04),
        color: muted ? 'text.secondary' : 'text.primary',
        fontSize: 12,
        lineHeight: '18px',
        whiteSpace: 'nowrap',
      }}
    >
      {children}
    </Box>
  );
}

/**
 * The status of one condition as a small chip: `True`, `False` or `Unknown`
 * with the condition's reason, or a dash when the object has no such
 * condition. `name` prefixes the value where there is no column heading to
 * say which condition it is.
 */
export function ConditionChip({ status, condition, name }: { status?: K8sCondition['status']; condition?: K8sCondition; name?: string }) {
  const theme = useTheme();
  const value = condition?.status ?? status;
  const ink = value === 'True' ? statusInk(theme, 'Ready') : value === 'False' ? statusInk(theme, 'Failing') : statusInk(theme, 'Unknown');
  const text = value === undefined ? '—' : `${value}${condition?.reason ? ` · ${condition.reason}` : ''}`;
  return (
    <Box
      component="span"
      data-condition={value ?? 'None'}
      sx={{
        display: 'inline-block',
        padding: '1px 7px',
        borderRadius: 6,
        border: '1px solid',
        borderColor: alpha(ink, value === undefined ? 0.2 : 0.45),
        color: value === undefined ? 'text.secondary' : ink,
        backgroundColor: value === undefined ? 'transparent' : alpha(ink, theme.palette.mode === 'dark' ? 0.18 : 0.12),
        fontFamily: fontMono,
        fontSize: 12,
        lineHeight: '18px',
        fontWeight: 600,
        whiteSpace: 'nowrap',
        '& + &': { ml: 0.5 },
      }}
    >
      {name && (
        <Box component="span" sx={{ color: 'text.secondary', fontWeight: 500 }}>
          {name}{' '}
        </Box>
      )}
      {text}
    </Box>
  );
}

/**
 * The hover and focus states of the views' rows, buttons and cards, which
 * the trace page's inline styles cannot express. Every rule is scoped to a
 * class the views own, and every colour comes from the theme.
 */
export function ViewStyles() {
  return (
    <GlobalStyles
      styles={(theme: Theme) => ({
        '.xpt-row-link:hover td': { backgroundColor: alpha(theme.palette.text.primary, 0.06) },
        '.xpt-row-link:focus-visible': { outline: `2px solid ${theme.palette.primary.main}`, outlineOffset: -2 },
        '.xpt-button:hover': { backgroundColor: alpha(theme.palette.text.primary, 0.06) },
        '.xpt-button:focus-visible, .xpt-input:focus-visible': { outline: `2px solid ${theme.palette.primary.main}`, outlineOffset: 1 },
        '.xpt-node-card:hover': { boxShadow: theme.shadows[2] },
      })}
    />
  );
}

export interface CompositeResourceListProps {
  /** Headlamp's plugin library, which the entrypoint read from `globalThis.pluginLib`. */
  lib: HeadlampPluginLib;
  /** Lists and watches one kind; Headlamp's `ApiProxy` by default. A test or a story injects a fake. */
  listAdapter?: ListAdapter;
  /** The rows shared with the other readers of the same composites; the shared cache by default. */
  cache?: ObjectCache<CompositeResourceRow>;
  /** The clock the statuses are evaluated at; `Date.now` by default. */
  now?: () => number;
}

/** The live list: the composite resources of the cluster through `useCompositeResources`, each name linking to its trace. */
export function CompositeResourceList({ lib, listAdapter, cache, now }: CompositeResourceListProps) {
  const cluster = currentCluster(lib.Utils) ?? '';
  // The plugin's settings: the stuck threshold every row's status is evaluated with, and whether Ready composites are hidden.
  const settings = useCrossplaneSettings();
  const { rows, skippedLegacyCluster, loading, error, refresh } = useCompositeResources({
    cluster,
    listAdapter,
    cache,
    now,
    stuckThresholdMs: thresholdMsOf(settings),
  });
  return (
    <CompositeResourceListView
      rows={rows}
      skippedLegacyCluster={skippedLegacyCluster}
      loading={loading}
      error={error}
      onRetry={refresh}
      rowHref={(row) => traceHref(lib, row)}
      now={now}
      hideReadyByDefault={settings.hideReadyByDefault}
    />
  );
}

/** Where the name of `target` leads: the trace route of its composite resource, in the cluster the list is open on. A `Cluster` composite's route spells `CLUSTER_SCOPE` where a namespace goes. */
export function traceHref(lib: Pick<HeadlampPluginLib, 'Utils'>, row: TraceTarget): string {
  return clusterPath(lib, traceRouteOf(row));
}

const styles = {
  view: { fontFamily: fontSans, fontVariantNumeric: 'tabular-nums', color: 'text.primary', fontSize: 14 },
  header: { display: 'flex', flexWrap: 'wrap', alignItems: 'flex-start', justifyContent: 'space-between', gap: '8px 24px', margin: '0 0 16px' } as const,
  title: { margin: 0, fontSize: 18, fontWeight: 650, lineHeight: 1.3, letterSpacing: '-0.01em' },
  subtitle: { margin: '2px 0 0', color: 'text.secondary', fontSize: 13 },
  summary: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 0.75 },
  notice: { marginBottom: 2, '& a': { color: 'inherit' } },
  // The table's card: its corners clip the table, which scrolls inside it.
  card: { backgroundColor: 'background.paper', border: '1px solid', borderColor: 'divider', borderRadius: 2, overflow: 'hidden' },
  toolbar: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 1, padding: '10px 16px', borderBottom: '1px solid', borderColor: 'divider' },
  search: { minWidth: 220, flex: '1 1 240px' },
  select: { fontFamily: fontMono, fontSize: 12, maxWidth: 240, minWidth: 140 },
  counter: { color: 'text.secondary', fontWeight: 600, whiteSpace: 'nowrap', marginLeft: 'auto' },
  table: { borderCollapse: 'collapse', width: '100%' },
  head: {
    padding: '10px 16px',
    textAlign: 'left',
    backgroundColor: (theme: Theme) => alpha(theme.palette.text.primary, 0.04),
    borderBottom: '1px solid',
    borderColor: 'divider',
    color: 'text.secondary',
    fontSize: 11,
    fontWeight: 600,
    letterSpacing: '0.06em',
    textTransform: 'uppercase',
    whiteSpace: 'nowrap',
  },
  cell: { padding: '12px 16px', textAlign: 'left', borderBottom: '1px solid', borderColor: 'divider', whiteSpace: 'nowrap' },
  // A row that opens a trace tints on hover; its cells carry the tint so the badges keep their own.
  row: { '&:hover td': { backgroundColor: (theme: Theme) => alpha(theme.palette.text.primary, 0.06) } },
  name: { fontFamily: fontMono, fontWeight: 600, whiteSpace: 'nowrap' },
  // The one column whose text is a sentence: it wraps instead of widening the table.
  detail: { padding: '12px 16px', textAlign: 'left', borderBottom: '1px solid', borderColor: 'divider', minWidth: 240, maxWidth: 640, whiteSpace: 'normal', overflowWrap: 'anywhere' },
  skeleton: { display: 'inline-block', width: '100%', maxWidth: 160 },
  empty: { margin: 0, padding: '24px 16px', color: 'text.secondary', textAlign: 'center' },
  // Rows exist but the filter hides them all: the message, and the button that shows them again.
  emptyFilter: { display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 1, padding: '24px 16px' },
  emptyText: { margin: 0, color: 'text.secondary', textAlign: 'center' },
} satisfies Record<string, unknown>;
