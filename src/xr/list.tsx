import { useEffect, useMemo, useState, type CSSProperties, type KeyboardEvent } from 'react';
import { buildTrace } from '../trace/build';
import { rollup } from '../trace/rollup';
import type { NodeStatus } from '../trace/rollup';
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

  return (
    <div style={styles.view}>
      {notices.length > 0 && (
        <div role="status" style={styles.notices}>
          {notices.map((notice) => (
            <p key={notice} style={styles.notice}>
              {notice}
            </p>
          ))}
        </div>
      )}
      <table style={styles.table}>
        <thead>
          <tr>
            {COLUMNS.map((column) => (
              <th key={column} scope="col" style={styles.cell}>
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
      {sorted.length === 0 && (
        <p style={styles.empty}>{loading ? 'Loading composite resources…' : 'No composite resources found.'}</p>
      )}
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
  return (
    <>
      <td style={styles.cell}>{row.kind}</td>
      <td style={styles.cell}>{row.namespace}</td>
      <td style={styles.cell}>{row.name}</td>
      <td style={styles.cell}>{condition(row.ready)}</td>
      <td style={styles.cell}>{condition(row.synced)}</td>
      <td style={styles.cell}>
        <StatusChip status={row.status} />
      </td>
      <td style={styles.detail} title={row.message}>
        {leaf && (
          <strong>
            {leaf.kind}/{leaf.name}{' '}
          </strong>
        )}
        {row.reason ?? (leaf ? leaf.status : '—')}
        {row.message !== undefined && row.message !== row.reason ? `: ${row.message}` : ''}
      </td>
    </>
  );
}

/** A status badge whose solid background and white text read the same in light and dark themes. */
export function StatusChip({ status }: { status: NodeStatus }) {
  return <span style={{ ...styles.chip, ...CHIP_COLORS[status] }}>{status}</span>;
}

/** A condition status as the table spells it; a dash when the object has no such condition. */
function condition(status: CompositeRow['ready']): string {
  return status === undefined ? '—' : status;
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

const styles: Record<string, CSSProperties> = {
  view: { overflowX: 'auto', color: 'inherit', fontSize: 14 },
  table: { borderCollapse: 'collapse', width: '100%' },
  cell: { padding: '6px 12px', textAlign: 'left', borderBottom: '1px solid rgba(128, 128, 128, 0.4)', whiteSpace: 'nowrap' },
  // The one column whose text is a sentence: it wraps instead of widening the table.
  detail: { padding: '6px 12px', textAlign: 'left', borderBottom: '1px solid rgba(128, 128, 128, 0.4)', minWidth: 360, maxWidth: 640, whiteSpace: 'normal', overflowWrap: 'anywhere' },
  row: { cursor: 'pointer' },
  empty: { padding: '12px', opacity: 0.8 },
  notices: { border: '1px solid #b26a00', borderRadius: 4, padding: '4px 12px', marginBottom: 8 },
  notice: { margin: '4px 0' },
  chip: { display: 'inline-block', padding: '1px 8px', borderRadius: 10, fontSize: 12, fontWeight: 600, color: '#fff' },
};

/** Solid backgrounds with white text, so a status reads the same in light and dark themes. */
const CHIP_COLORS: Record<NodeStatus, CSSProperties> = {
  'not-readable': { background: '#6a1b9a' },
  missing: { background: '#e65100' },
  failing: { background: '#c62828' },
  unknown: { background: '#b26a00' },
  ready: { background: '#2e7d32' },
};
