import { splitApiVersion } from '../trace/discover';
import type { ConditionStatus, FailingLeaf, NodeStatus, TraceRollup } from '../trace/rollup';
import { statusSeverity } from '../trace/rollup';

/**
 * The composite resource list's row model: one rolled-up trace turned into
 * what the table shows, and the order it shows rows in.
 *
 * Pure: no React or Headlamp code is involved.
 */

/** The route of the trace view, whose page is in `./trace`. */
export const TRACE_ROUTE = '/crossplane/trace/:group/:version/:kind/:namespace/:name';

/** One composite resource in the list. */
export interface CompositeResourceRow {
  /** `apiVersion/kind/namespace/name`. */
  id: string;
  apiVersion: string;
  kind: string;
  namespace: string;
  name: string;
  /**
   * The worst status of the trace: the composite's own or its failing leaf's,
   * whichever is more severe, so that a composite whose composed resource is
   * missing sorts as `missing` even while its own `Ready` condition is `False`.
   */
  status: NodeStatus;
  /** The composite's `Ready` condition status, when it has one. */
  ready?: ConditionStatus;
  /** The composite's `Synced` condition status, when it has one. */
  synced?: ConditionStatus;
  /** The deepest failing, missing or not readable node of the trace; `null` when it is healthy. */
  failingLeaf: FailingLeaf | null;
  /** Why the row is not ready: the failing leaf's reason, else the composite's own. */
  reason?: string;
  /** The failing leaf's or the composite's message, when known. */
  message?: string;
}

/** The more severe of two statuses; `own` when there is no other. */
function worstStatus(own: NodeStatus, other: NodeStatus | undefined): NodeStatus {
  return other !== undefined && statusSeverity(other) > statusSeverity(own) ? other : own;
}

/** The identity of one object, as `traceRoute` needs it. */
export interface TraceTarget {
  apiVersion: string;
  kind: string;
  namespace: string;
  name: string;
}

/** Turns the rollup of one composite's trace into its row. */
export function compositeRow(trace: TraceRollup): CompositeResourceRow {
  const { root, failingLeaf } = trace;
  const reason = failingLeaf?.reason ?? root.reason;
  const message = failingLeaf?.message ?? root.message;
  return {
    id: root.id,
    apiVersion: root.apiVersion,
    kind: root.kind,
    namespace: root.namespace,
    name: root.name,
    status: worstStatus(trace.status, failingLeaf?.status),
    ...(root.ready === undefined ? {} : { ready: root.ready }),
    ...(root.synced === undefined ? {} : { synced: root.synced }),
    failingLeaf,
    ...(reason === undefined ? {} : { reason }),
    ...(message === undefined ? {} : { message }),
  };
}

/**
 * Sorts rows for the list: failing, missing and not readable resources first
 * (`statusSeverity`, highest first), then ties broken by kind, namespace and
 * name in code point order, so the order never depends on the input or on a
 * locale. The input is not mutated.
 */
export function sortCompositeRows<T extends CompositeResourceRow>(rows: readonly T[]): T[] {
  return [...rows].sort(
    (a, b) =>
      statusSeverity(b.status) - statusSeverity(a.status) ||
      compareText(a.kind, b.kind) ||
      compareText(a.namespace, b.namespace) ||
      compareText(a.name, b.name)
  );
}

/** The trace view route of one object. */
export function traceRoute(target: TraceTarget): string {
  const { group, version } = splitApiVersion(target.apiVersion);
  const segments = [group, version, target.kind, target.namespace, target.name];
  return `/crossplane/trace/${segments.map(encodeURIComponent).join('/')}`;
}

/** Code point order, so the result does not depend on a locale. */
function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Which rows the list shows. Every field is empty or `'all'` in `NO_COMPOSITE_ROW_FILTER`, which matches every row. */
export interface CompositeRowFilter {
  /** Matched, trimmed and case-insensitively, against `name`, `namespace`, `kind` and `reason`; empty matches every row. */
  query: string;
  /** The exact kind to show; empty for every kind. */
  kind: string;
  /** The exact namespace to show; empty for every namespace. */
  namespace: string;
  /** `missing` shows rows whose status is `missing` or `not-readable`; `all` shows every row. */
  status: 'all' | 'failing' | 'missing' | 'ready';
}

/** The filter that shows every row. */
export const NO_COMPOSITE_ROW_FILTER: CompositeRowFilter = { query: '', kind: '', namespace: '', status: 'all' };

/** The statuses one chip of the header filters by: `all` is the absence of a status filter. */
export type CompositeRowFilterStatus = Exclude<CompositeRowFilter['status'], 'all'>;

/** Whether a row's status is the one a status filter selects. */
const STATUS_MATCHERS: Record<CompositeRowFilter['status'], (status: NodeStatus) => boolean> = {
  all: () => true,
  failing: (status) => status === 'failing',
  missing: (status) => status === 'missing' || status === 'not-readable',
  ready: (status) => status === 'ready',
};

/**
 * The rows a filter shows, in the order they were given: a row matches when
 * its status, kind and namespace are the selected ones and its `name`,
 * `namespace`, `kind` or `reason` contains the query, trimmed and without
 * regard to case. The input is not mutated.
 */
export function filterCompositeRows(rows: readonly CompositeResourceRow[], filter: CompositeRowFilter): CompositeResourceRow[] {
  const query = filter.query.trim().toLowerCase();
  const matchesStatus = STATUS_MATCHERS[filter.status];
  return rows.filter(
    (row) =>
      matchesStatus(row.status) &&
      (filter.kind === '' || row.kind === filter.kind) &&
      (filter.namespace === '' || row.namespace === filter.namespace) &&
      (query === '' || [row.name, row.namespace, row.kind, row.reason ?? ''].some((field) => field.toLowerCase().includes(query)))
  );
}

/**
 * The filter after one status chip of the header was clicked: the chip's
 * status, or `'all'` when that chip was already the active status filter.
 */
export function toggleCompositeRowStatus(filter: CompositeRowFilter, status: CompositeRowFilterStatus): CompositeRowFilter {
  return { ...filter, status: filter.status === status ? 'all' : status };
}

/** Whether a filter hides any row: whether anything other than `NO_COMPOSITE_ROW_FILTER` is selected. */
export function isCompositeRowFilterActive(filter: CompositeRowFilter): boolean {
  return filter.query.trim() !== '' || filter.kind !== '' || filter.namespace !== '' || filter.status !== 'all';
}

/**
 * The distinct non-empty values, sorted in code point order so the result
 * does not depend on a locale: the options of the kind and namespace lists.
 */
export function distinctSorted(values: readonly string[]): string[] {
  return [...new Set(values.filter((value) => value !== ''))].sort(compareText);
}
