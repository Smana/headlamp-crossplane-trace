import { splitApiVersion } from '../trace/discover';
import type { ConditionStatus, FailingLeaf, NodeStatus, TraceRollup } from '../trace/rollup';
import { statusSeverity } from '../trace/rollup';

/**
 * The composite resource list's row model: one rolled-up trace turned into
 * what the table shows, and the order it shows rows in.
 *
 * Pure: no React or Headlamp code is involved.
 */

/** The route of the trace view. Slice 4b replaces the placeholder page at this path. */
export const TRACE_ROUTE = '/crossplane/trace/:group/:version/:kind/:namespace/:name';

/** One composite resource in the list. */
export interface CompositeRow {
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
export function compositeRow(trace: TraceRollup): CompositeRow {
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
export function sortCompositeRows<T extends CompositeRow>(rows: readonly T[]): T[] {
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
