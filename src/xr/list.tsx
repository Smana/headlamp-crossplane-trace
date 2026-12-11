import { useEffect, useMemo, useState, type CSSProperties, type KeyboardEvent, type ReactNode } from 'react';
import { buildTrace } from '../trace/build';
import { rollup, type ConditionStatus, type NodeStatus } from '../trace/rollup';
import { StatusBadge } from '../ui/StatusBadge';
import { baseStyle, cardShadow, fontSans, hairline, ink, monoStyle, outerCardStyle, radius, statusColors, surface } from '../ui/theme';
import { clusterPath, headlampClusterReader, type HeadlampPluginLib, type HeadlampRouter } from './headlamp';
import { loadSnapshot, type ClusterSnapshot } from './loader';
import {
  NO_COMPOSITE_ROW_FILTER,
  compositeRow,
  distinctSorted,
  filterCompositeRows,
  isCompositeRowFilterActive,
  sortCompositeRows,
  toggleCompositeRowStatus,
  traceRoute,
  type CompositeResourceRow,
  type CompositeRowFilter,
  type CompositeRowFilterStatus,
} from './rows';

/**
 * The composite resource list.
 *
 * `CompositeResourceListView` is the presentational part: it renders rows
 * without a cluster, so Storybook and tests use it directly.
 * `CompositeResourceList` is the live wrapper for Headlamp: it loads the rows
 * through Headlamp's `ApiProxy` and navigates to the trace route, whose page
 * is in `./trace`.
 */

export interface CompositeResourceListViewProps {
  /** One row per composite resource, in any order: failing, missing and not readable rows are shown first. */
  rows: readonly CompositeResourceRow[];
  /** What could not be loaded. */
  notices?: readonly string[];
  /** Called with the row that was clicked or activated with the keyboard. */
  onSelect?: (row: CompositeResourceRow) => void;
  /** Whether the rows are still loading. */
  loading?: boolean;
  /** The filter the view opens with: none by default. Stories and tests use it to show a filtered list. */
  initialFilter?: CompositeRowFilter;
}

const COLUMNS = ['Kind', 'Namespace', 'Name', 'Ready', 'Synced', 'Status', 'Failing Leaf / Reason'] as const;

export function CompositeResourceListView({ rows, notices = [], onSelect, loading = false, initialFilter }: CompositeResourceListViewProps) {
  const [filter, setFilter] = useState<CompositeRowFilter>(initialFilter ?? NO_COMPOSITE_ROW_FILTER);
  const sorted = useMemo(() => sortCompositeRows(rows), [rows]);
  const counts = useMemo(() => countByStatus(sorted), [sorted]);
  // The options come from the rows, so no kind or namespace is hardcoded; a
  // selected value the rows no longer contain is read as "all", the option the
  // select then shows.
  const kinds = useMemo(() => distinctSorted(rows.map((row) => row.kind)), [rows]);
  const namespaces = useMemo(() => distinctSorted(rows.map((row) => row.namespace)), [rows]);
  const kind = kinds.includes(filter.kind) ? filter.kind : '';
  const namespace = namespaces.includes(filter.namespace) ? filter.namespace : '';
  const shown = useMemo(() => filterCompositeRows(sorted, { ...filter, kind, namespace }), [sorted, filter, kind, namespace]);
  const filtered = isCompositeRowFilterActive({ ...filter, kind, namespace });
  const clear = () => setFilter({ ...NO_COMPOSITE_ROW_FILTER });

  return (
    <div style={styles.view}>
      <ViewStyles />
      <header style={styles.header}>
        <div>
          <h2 style={styles.title}>Crossplane Composite Resources</h2>
          <p style={styles.subtitle}>Discovered dynamically across Crossplane v2 XRDs</p>
        </div>
        {/* Each chip is a toggle: it shows only the rows of its status, and clicking it again shows every row. */}
        <div style={styles.summary} role="group" aria-label="Composite resources by status">
          <FilterChip active={filter.status === 'all'} onClick={() => setFilter((previous) => ({ ...previous, status: 'all' }))} inactiveTitle="Show every composite resource">
            <span style={styles.metric}>
              Total <span style={styles.metricValue}>{sorted.length}</span>
            </span>
          </FilterChip>
          <StatusFilterChip filter={filter} status="failing" label="Failing" count={counts.failing} onChange={setFilter} />
          <StatusFilterChip filter={filter} status="missing" label="Missing" count={counts.missing} onChange={setFilter} />
          {counts['not-readable'] > 0 && <StatusBadge status="not-readable" label="Not readable" count={counts['not-readable']} />}
          {counts.unknown > 0 && <StatusBadge status="unknown" label="Unknown" count={counts.unknown} />}
          <StatusFilterChip filter={filter} status="ready" label="Ready" count={counts.ready} onChange={setFilter} />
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
      <div style={styles.card}>
        {sorted.length > 0 && (
          <div style={styles.toolbar} role="search" aria-label="Filter composite resources">
            <input
              type="search"
              className="xpt-input"
              style={styles.search}
              aria-label="Search composite resources"
              placeholder="Search by name, kind, namespace, or reason..."
              value={filter.query}
              onChange={(event) => setFilter((previous) => ({ ...previous, query: event.target.value }))}
            />
            <select
              className="xpt-input"
              style={styles.select}
              aria-label="Filter by kind"
              value={kind}
              onChange={(event) => setFilter((previous) => ({ ...previous, kind: event.target.value }))}
            >
              <option value="">All kinds</option>
              {kinds.map((value) => (
                <option key={value} value={value}>
                  {value}
                </option>
              ))}
            </select>
            <select
              className="xpt-input"
              style={styles.select}
              aria-label="Filter by namespace"
              value={namespace}
              onChange={(event) => setFilter((previous) => ({ ...previous, namespace: event.target.value }))}
            >
              <option value="">All namespaces</option>
              {namespaces.map((value) => (
                <option key={value} value={value}>
                  {value}
                </option>
              ))}
            </select>
            {filtered && (
              <>
                <span style={styles.counter} aria-live="polite">
                  Showing {shown.length} of {sorted.length}
                </span>
                <button type="button" className="xpt-button" style={styles.clear} onClick={clear}>
                  Clear filters
                </button>
              </>
            )}
          </div>
        )}
        <div style={styles.scroll}>
          <table style={styles.table}>
            <thead>
              <tr>
                {COLUMNS.map((column) => (
                  <th key={column} scope="col" style={styles.head}>
                    {column}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {shown.map((row) => (
                <CompositeResourceListRow key={row.id} row={row} onSelect={onSelect} />
              ))}
            </tbody>
          </table>
        </div>
        {shown.length === 0 &&
          (sorted.length > 0 ? (
            // Rows exist but the filter hides them all: offer to clear it, not the message of a cluster without composites.
            <div style={styles.emptyFilter}>
              <p style={styles.emptyText}>No composite resources match the current filters.</p>
              <button type="button" className="xpt-button" style={styles.clear} onClick={clear}>
                Clear filters
              </button>
            </div>
          ) : (
            <p style={styles.empty}>{loading ? 'Loading composite resources…' : 'No composite resources found.'}</p>
          ))}
      </div>
    </div>
  );
}

/**
 * One status chip of the header as a toggle button: pressed while it is the
 * active status filter. `missing` also selects the rows that are not readable,
 * as `filterCompositeRows` does.
 */
function StatusFilterChip({
  filter,
  status,
  label,
  count,
  onChange,
}: {
  filter: CompositeRowFilter;
  status: CompositeRowFilterStatus;
  label: string;
  count: number;
  onChange: (update: (previous: CompositeRowFilter) => CompositeRowFilter) => void;
}) {
  const active = filter.status === status;
  return (
    <FilterChip
      active={active}
      onClick={() => onChange((previous) => toggleCompositeRowStatus(previous, status))}
      inactiveTitle={`Show only ${label.toLowerCase()} composite resources`}
    >
      <StatusBadge status={status} label={label} count={count} />
    </FilterChip>
  );
}

/** A chip of the header as a toggle button: a hairline ring around the chip while it is pressed. */
function FilterChip({
  active,
  onClick,
  inactiveTitle,
  children,
}: {
  active: boolean;
  onClick: () => void;
  /** What clicking does while the chip is not pressed; pressed, it clears the status filter. */
  inactiveTitle: string;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      className="xpt-button"
      style={{ ...styles.chip, ...(active ? styles.chipPressed : undefined) }}
      aria-pressed={active}
      title={active ? 'Show every composite resource' : inactiveTitle}
      onClick={onClick}
    >
      {children}
    </button>
  );
}

function CompositeResourceListRow({
  row,
  onSelect,
}: {
  row: CompositeResourceRow;
  onSelect?: (row: CompositeResourceRow) => void;
}) {
  // Without a selection handler the row is still a table row: cells placed
  // directly in the body would render as one line instead of one row each.
  if (!onSelect) {
    return (
      <tr>
        <RowCells row={row} />
      </tr>
    );
  }
  const activate = () => onSelect(row);
  return (
    <tr
      className="xpt-row-link"
      style={styles.row}
      tabIndex={0}
      role="link"
      aria-label={`Trace ${row.kind} ${row.name} in namespace ${row.namespace}`}
      onClick={activate}
      onKeyDown={(event: KeyboardEvent<HTMLTableRowElement>) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          activate();
        }
      }}
    >
      <RowCells row={row} />
    </tr>
  );
}

function RowCells({ row }: { row: CompositeResourceRow }) {
  const leaf = row.failingLeaf;
  const failure = `${row.reason ?? (leaf ? leaf.status : '—')}${
    row.message !== undefined && row.message !== row.reason ? `: ${row.message}` : ''
  }`;
  return (
    <>
      <td style={styles.cell}>
        <MonoBadge>{row.kind}</MonoBadge>
      </td>
      <td style={styles.cell}>
        <MonoBadge muted>{row.namespace}</MonoBadge>
      </td>
      <td style={{ ...styles.cell, ...monoStyle, fontWeight: 600 }}>{row.name}</td>
      <td style={styles.cell}>
        <ConditionChip status={row.ready} />
      </td>
      <td style={styles.cell}>
        <ConditionChip status={row.synced} />
      </td>
      <td style={styles.cell}>
        <StatusBadge status={row.status} />
      </td>
      <td style={styles.detail} title={row.message}>
        {leaf && (
          <strong style={styles.leaf}>
            {leaf.kind}/{leaf.name}
          </strong>
        )}
        <span style={{ ...monoStyle, overflowWrap: 'anywhere' }}>{failure}</span>
      </td>
    </>
  );
}

/** A monospace badge for an identifier: a kind or a namespace. */
export function MonoBadge({ children, muted = false }: { children: ReactNode; muted?: boolean }) {
  return <span style={{ ...styles.monoBadge, ...(muted ? styles.monoBadgeMuted : undefined) }}>{children}</span>;
}

/**
 * The status of one condition as a small chip: `True`, `False`, or a dash when
 * the object has no such condition. `name` prefixes the value where there is
 * no column heading to say which condition it is.
 */
export function ConditionChip({ status, name }: { status: ConditionStatus | undefined; name?: string }) {
  return (
    <span style={{ ...styles.condition, ...CONDITION_COLORS[status ?? 'None'] }}>
      {name && (
        <span style={styles.conditionName}>{name} </span>
      )}
      {status ?? '—'}
    </span>
  );
}

/**
 * The hover and focus states of the views' rows, buttons and cards, which an
 * inline style cannot express. Every rule is scoped to a class the views own.
 */
export function ViewStyles() {
  return <style>{INTERACTIVE_CSS}</style>;
}

const INTERACTIVE_CSS = [
  '.xpt-row-link:hover td { background-color: #f8fafc; }',
  '.xpt-row-link:focus-visible { outline: 2px solid #94a3b8; outline-offset: -2px; }',
  '.xpt-button:hover { background-color: #f1f5f9; border-color: #cbd5e1; color: #0f172a; }',
  '.xpt-button:focus-visible { outline: 2px solid #94a3b8; outline-offset: 1px; }',
  '.xpt-input:focus-visible { outline: 2px solid #94a3b8; outline-offset: 1px; }',
  '.xpt-node-card:hover { box-shadow: 0 1px 2px rgba(15, 23, 42, 0.08), 0 2px 6px rgba(15, 23, 42, 0.06); }',
].join('\n');

/** How many rows have each status. */
function countByStatus(rows: readonly CompositeResourceRow[]): Record<NodeStatus, number> {
  const counts: Record<NodeStatus, number> = { 'not-readable': 0, missing: 0, failing: 0, unknown: 0, ready: 0 };
  for (const row of rows) {
    counts[row.status] += 1;
  }
  return counts;
}

export interface CompositeResourceListProps {
  /** Headlamp's plugin library, which the entrypoint read from `globalThis.pluginLib`. */
  lib: HeadlampPluginLib;
}

/** The live list: loads the composite resources through Headlamp and traces each one. */
export function CompositeResourceList({ lib }: CompositeResourceListProps) {
  const reader = useMemo(() => headlampClusterReader(lib.ApiProxy), [lib]);
  const [snapshot, setSnapshot] = useState<ClusterSnapshot | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    loadSnapshot(reader).then(
      (loaded) => {
        if (active) {
          setSnapshot(loaded);
        }
      },
      (reason: unknown) => {
        if (active) {
          setError(`Could not load composite resources: ${String(reason)}`);
        }
      }
    );
    return () => {
      active = false;
    };
  }, [reader]);

  const rows = useMemo(() => rowsOf(snapshot), [snapshot]);
  const notices = error ? [...(snapshot?.notices ?? []), error] : (snapshot?.notices ?? []);

  if (lib.ReactRouter) {
    return <NavigatingCompositeResourceList lib={lib} router={lib.ReactRouter} rows={rows} notices={notices} loading={snapshot === null} />;
  }
  return <CompositeResourceListView rows={rows} notices={notices} loading={snapshot === null} />;
}

/** Where the list goes when `row` is selected: the trace route of its composite resource, in the cluster the list is open on. */
export function traceHref(lib: Pick<HeadlampPluginLib, 'Utils'>, row: CompositeResourceRow): string {
  return clusterPath(lib, traceRoute(row));
}

/**
 * The list with row selection wired to Headlamp's router. Rendered only
 * inside Headlamp, where the router exists.
 */
function NavigatingCompositeResourceList({
  lib,
  router,
  rows,
  notices,
  loading,
}: {
  lib: HeadlampPluginLib;
  router: HeadlampRouter;
  rows: CompositeResourceRow[];
  notices: string[];
  loading: boolean;
}) {
  const history = router.useHistory();
  return (
    <CompositeResourceListView
      rows={rows}
      notices={notices}
      loading={loading}
      onSelect={(row) => history.push(traceHref(lib, row))}
    />
  );
}

/** One row per composite, each traced against the whole snapshot. */
function rowsOf(snapshot: ClusterSnapshot | null): CompositeResourceRow[] {
  if (!snapshot) {
    return [];
  }
  return snapshot.composites.map((composite) =>
    compositeRow(rollup(buildTrace(composite, snapshot.objects, snapshot.events, snapshot.unreadableIds)))
  );
}

/** A white surface with a hairline and a soft shadow. */
const innerSurface: CSSProperties = { background: surface, border: `1px solid ${hairline}`, borderRadius: radius.inner, boxShadow: cardShadow };

const styles: Record<string, CSSProperties> = {
  view: { ...baseStyle, ...outerCardStyle, fontSize: 14 },
  header: { display: 'flex', flexWrap: 'wrap', alignItems: 'flex-start', justifyContent: 'space-between', gap: '8px 24px', margin: '0 0 16px' },
  title: { margin: 0, fontSize: 18, fontWeight: 650, lineHeight: 1.3, letterSpacing: '-0.01em' },
  subtitle: { margin: '2px 0 0', fontSize: 13, color: ink.muted },
  summary: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6 },
  // The one metric that is not a status: a neutral pill with the same shape as the badges around it.
  metric: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 5,
    padding: '2px 9px',
    borderRadius: radius.pill,
    border: `1px solid ${hairline}`,
    background: '#f8fafc',
    color: ink.muted,
    fontSize: 12,
    fontWeight: 600,
    lineHeight: '16px',
    whiteSpace: 'nowrap',
    fontVariantNumeric: 'tabular-nums',
  },
  metricValue: { color: ink.text },
  // A chip as a toggle: transparent until pressed, when a ring of the same shape hugs the badge.
  chip: {
    display: 'inline-flex',
    padding: 2,
    borderRadius: radius.pill,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: 'transparent',
    fontFamily: 'inherit',
    lineHeight: 0,
    cursor: 'pointer',
  },
  chipPressed: { borderColor: ink.faint, background: '#e2e8f0' },
  // The filter toolbar: search, the kind and namespace lists, then the count and the way back.
  toolbar: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8, padding: '10px 16px', borderBottom: `1px solid ${hairline}`, background: '#f8fafc' },
  control: {
    fontFamily: fontSans,
    padding: '5px 10px',
    borderRadius: radius.inner,
    border: `1px solid ${hairline}`,
    background: surface,
    color: ink.text,
    fontSize: 13,
    lineHeight: '18px',
  },
  search: { minWidth: 220, flex: '1 1 240px' },
  select: { ...monoStyle, fontSize: 12, maxWidth: 240 },
  counter: { color: ink.muted, fontSize: 12, fontWeight: 600, whiteSpace: 'nowrap' },
  clear: {
    fontFamily: fontSans,
    padding: '3px 10px',
    borderRadius: radius.pill,
    border: `1px solid ${hairline}`,
    background: surface,
    color: ink.muted,
    fontSize: 12,
    fontWeight: 600,
    lineHeight: '18px',
    whiteSpace: 'nowrap',
    cursor: 'pointer',
  },
  notices: { ...innerSurface, border: `1px solid ${statusColors.missing.border}`, background: statusColors.missing.bg, color: statusColors.missing.text, padding: '4px 12px', marginBottom: 12 },
  notice: { margin: '4px 0' },
  // The table's card: its corners clip the table, which scrolls inside it.
  card: { ...innerSurface, borderRadius: radius.outer, overflow: 'hidden' },
  scroll: { overflowX: 'auto' },
  table: { borderCollapse: 'collapse', width: '100%' },
  head: {
    padding: '10px 16px',
    textAlign: 'left',
    background: '#f8fafc',
    borderBottom: `1px solid ${hairline}`,
    color: ink.muted,
    fontSize: 11,
    fontWeight: 600,
    letterSpacing: '0.06em',
    textTransform: 'uppercase',
    whiteSpace: 'nowrap',
  },
  cell: { padding: '12px 16px', textAlign: 'left', borderBottom: `1px solid ${hairline}`, whiteSpace: 'nowrap' },
  // A row that opens a trace tints on hover (`.xpt-row-link`); its cells carry the tint so the badges keep their own.
  row: { cursor: 'pointer' },
  // The one column whose text is a sentence: it wraps instead of widening the table.
  detail: { padding: '12px 16px', textAlign: 'left', borderBottom: `1px solid ${hairline}`, minWidth: 360, maxWidth: 640, whiteSpace: 'normal', overflowWrap: 'anywhere' },
  leaf: { display: 'block', ...monoStyle, fontSize: 12, marginBottom: 2 },
  monoBadge: {
    ...monoStyle,
    display: 'inline-block',
    padding: '1px 7px',
    borderRadius: 6,
    border: `1px solid ${hairline}`,
    background: '#f8fafc',
    color: ink.text,
    fontSize: 12,
    lineHeight: '18px',
    whiteSpace: 'nowrap',
  },
  monoBadgeMuted: { color: ink.muted, background: surface },
  condition: {
    display: 'inline-block',
    padding: '1px 7px',
    borderRadius: 6,
    border: `1px solid ${hairline}`,
    fontSize: 12,
    lineHeight: '18px',
    fontWeight: 600,
    whiteSpace: 'nowrap',
  },
  conditionName: { color: ink.muted, fontWeight: 500 },
  empty: { margin: 0, padding: '24px 16px', color: ink.muted, textAlign: 'center' },
  // Rows exist but the filter hides them all: the message, and the button that shows them again.
  emptyFilter: { display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 8, padding: '24px 16px' },
  emptyText: { margin: 0, color: ink.muted, textAlign: 'center' },
};

/** The chip of a condition: green for `True`, red for `False`, neutral for no condition. */
const CONDITION_COLORS: Record<string, CSSProperties | undefined> = {
  True: { background: statusColors.ready.bg, borderColor: statusColors.ready.border, color: statusColors.ready.text },
  False: { background: statusColors.failing.bg, borderColor: statusColors.failing.border, color: statusColors.failing.text },
  Unknown: { background: statusColors.unknown.bg, borderColor: statusColors.unknown.border, color: statusColors.unknown.text },
};
