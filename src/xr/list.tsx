import { useEffect, useMemo, useState, type CSSProperties, type KeyboardEvent, type ReactNode } from 'react';
import { buildTrace } from '../trace/build';
import { rollup, type ConditionStatus, type NodeStatus } from '../trace/rollup';
import { StatusBadge } from '../ui/StatusBadge';
import { baseStyle, cardShadow, hairline, ink, monoStyle, outerCardStyle, radius, statusColors, surface } from '../ui/theme';
import { clusterPath, headlampClusterReader, type HeadlampPluginLib, type HeadlampRouter } from './headlamp';
import { loadSnapshot, type ClusterSnapshot } from './loader';
import { compositeRow, sortCompositeRows, traceRoute, type CompositeRow } from './rows';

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
  rows: readonly CompositeRow[];
  /** What could not be loaded. */
  notices?: readonly string[];
  /** Called with the row that was clicked or activated with the keyboard. */
  onSelect?: (row: CompositeRow) => void;
  /** Whether the rows are still loading. */
  loading?: boolean;
}

const COLUMNS = ['Kind', 'Namespace', 'Name', 'Ready', 'Synced', 'Status', 'Failing Leaf / Reason'] as const;

export function CompositeResourceListView({ rows, notices = [], onSelect, loading = false }: CompositeResourceListViewProps) {
  const sorted = useMemo(() => sortCompositeRows(rows), [rows]);
  const counts = useMemo(() => countByStatus(sorted), [sorted]);

  return (
    <div style={styles.view}>
      <ViewStyles />
      <header style={styles.header}>
        <div>
          <h2 style={styles.title}>Crossplane Composite Resources</h2>
          <p style={styles.subtitle}>Discovered dynamically across Crossplane v2 XRDs</p>
        </div>
        <div style={styles.summary} role="group" aria-label="Composite resources by status">
          <span style={styles.metric}>
            Total <span style={styles.metricValue}>{sorted.length}</span>
          </span>
          <StatusBadge status="failing" label="Failing" count={counts.failing} />
          <StatusBadge status="missing" label="Missing" count={counts.missing} />
          {counts['not-readable'] > 0 && <StatusBadge status="not-readable" label="Not readable" count={counts['not-readable']} />}
          {counts.unknown > 0 && <StatusBadge status="unknown" label="Unknown" count={counts.unknown} />}
          <StatusBadge status="ready" label="Ready" count={counts.ready} />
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
              {sorted.map((row) => (
                <CompositeResourceListRow key={row.id} row={row} onSelect={onSelect} />
              ))}
            </tbody>
          </table>
        </div>
        {sorted.length === 0 && (
          <p style={styles.empty}>{loading ? 'Loading composite resources…' : 'No composite resources found.'}</p>
        )}
      </div>
    </div>
  );
}

function CompositeResourceListRow({
  row,
  onSelect,
}: {
  row: CompositeRow;
  onSelect?: (row: CompositeRow) => void;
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

function RowCells({ row }: { row: CompositeRow }) {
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
  '.xpt-node-card:hover { box-shadow: 0 1px 2px rgba(15, 23, 42, 0.08), 0 2px 6px rgba(15, 23, 42, 0.06); }',
].join('\n');

/** How many rows have each status. */
function countByStatus(rows: readonly CompositeRow[]): Record<NodeStatus, number> {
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
export function traceHref(lib: Pick<HeadlampPluginLib, 'Utils'>, row: CompositeRow): string {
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
  rows: CompositeRow[];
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
function rowsOf(snapshot: ClusterSnapshot | null): CompositeRow[] {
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
};

/** The chip of a condition: green for `True`, red for `False`, neutral for no condition. */
const CONDITION_COLORS: Record<string, CSSProperties | undefined> = {
  True: { background: statusColors.ready.bg, borderColor: statusColors.ready.border, color: statusColors.ready.text },
  False: { background: statusColors.failing.bg, borderColor: statusColors.failing.border, color: statusColors.failing.text },
  Unknown: { background: statusColors.unknown.bg, borderColor: statusColors.unknown.border, color: statusColors.unknown.text },
};
