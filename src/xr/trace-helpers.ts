import type { K8sEvent } from '../trace/types';

/**
 * Small pure helpers of the trace page: the CLI command that reproduces the
 * trace, the Headlamp route of a node's detail page and the order of events.
 *
 * Nothing here reads the cluster, the clock or the DOM, so the page and its
 * stories give them plain data and get plain strings and arrays back.
 */

/** Enough of a trace node to name the resource on the command line or in a route. */
export interface TraceRef {
  kind: string;
  name: string;
  /** Absent for a cluster-scoped resource. */
  namespace?: string;
}

/**
 * The Crossplane v2.5 CLI command that traces the composite resource `ref`.
 *
 * A `Namespaced` composite is traced with its namespace; a `Cluster` composite,
 * which has none, without.
 */
export function formatTraceCommand(ref: TraceRef): string {
  const target = `${ref.kind}/${ref.name}`;
  return ref.namespace === undefined ? `crossplane resource trace ${target}` : `crossplane resource trace ${target} -n ${ref.namespace}`;
}

/** A resource as `apiVersion`, `kind`, `metadata.name` and, when namespaced, `metadata.namespace` describe it. */
export interface RouteRef {
  apiVersion: string;
  kind: string;
  name: string;
  /** Absent for a cluster-scoped resource. */
  namespace?: string;
}

/**
 * The API groups of the resources Headlamp ships classes for. Headlamp names
 * these by their plural alone (`deployments`, `ingresses`) and every other
 * kind, a custom resource, by `plural.group` (`httproutes.gateway.networking.k8s.io`).
 */
const BUILT_IN_GROUPS: ReadonlySet<string> = new Set([
  'admissionregistration.k8s.io',
  'apps',
  'autoscaling',
  'autoscaling.k8s.io',
  'batch',
  'coordination.k8s.io',
  'discovery.k8s.io',
  'metrics.k8s.io',
  'networking.k8s.io',
  'node.k8s.io',
  'policy',
  'rbac.authorization.k8s.io',
  'scheduling.k8s.io',
  'storage.k8s.io',
]);

/** The segment Headlamp's routes give a kind: the plural, followed by `.<group>` for a custom resource. */
function resourceTypeOf(ref: Pick<RouteRef, 'apiVersion' | 'kind'>): string {
  const slash = ref.apiVersion.indexOf('/');
  const group = slash === -1 ? '' : ref.apiVersion.slice(0, slash);
  const plural = pluralOf(ref.kind);
  return group === '' || BUILT_IN_GROUPS.has(group) ? plural : `${plural}.${group}`;
}

/**
 * The plural of a kind, derived from its name the way Headlamp derives the
 * ones it does not list explicitly: `Deployment` becomes `deployments`,
 * `GatewayClass` `gatewayclasses` and `NetworkPolicy` `networkpolicies`. A custom
 * resource whose definition declares a different `spec.names.plural` is the
 * one case this cannot know from the kind alone.
 */
function pluralOf(kind: string): string {
  const lower = kind.toLowerCase();
  if (lower.endsWith('ss') || lower.endsWith('x') || lower.endsWith('ch') || lower.endsWith('sh')) {
    return `${lower}es`;
  }
  // `Endpoints` is already plural; `s` alone is left as it is.
  if (lower.endsWith('s')) {
    return lower;
  }
  if (lower.endsWith('y') && !/[aeiou]y$/.test(lower)) {
    return `${lower.slice(0, -1)}ies`;
  }
  return `${lower}s`;
}

/**
 * Headlamp's route to the detail page of the resource `ref`, to hand to the
 * router or an anchor.
 *
 * Headlamp keeps each cluster's pages under `/c/<cluster>`; a namespaced
 * resource's page adds its namespace before the resource type, and a
 * cluster-scoped one leaves it out. Without a `cluster`, the route is the one
 * of a page Headlamp serves outside any cluster.
 */
export function resourceDetailRoute(ref: RouteRef, cluster?: string): string {
  const segments = [
    ...(cluster === undefined ? [] : ['c', cluster]),
    ...(ref.namespace === undefined ? [] : [ref.namespace]),
    resourceTypeOf(ref),
    ref.name,
  ];
  return `/${segments.map((segment) => encodeURIComponent(segment)).join('/')}`;
}

/** The time an event was last seen at: `lastTimestamp`, else `eventTime`, else `firstTimestamp`. */
function eventTimeOf(event: K8sEvent): number {
  const stamp = event.lastTimestamp ?? event.eventTime ?? event.firstTimestamp;
  if (stamp === undefined) {
    return Number.NEGATIVE_INFINITY;
  }
  const time = Date.parse(stamp);
  return Number.isNaN(time) ? Number.NEGATIVE_INFINITY : time;
}

/**
 * Every event, `Normal` and `Warning` alike, newest first: the one with the
 * most recent `lastTimestamp`, `eventTime` or `firstTimestamp` comes first.
 * An event without any of the three sorts last, and events with the same time
 * keep their relative order. The input is not modified.
 */
export function sortEventsNewestFirst(events: readonly K8sEvent[]): K8sEvent[] {
  return events
    .map((event, index) => ({ event, index, time: eventTimeOf(event) }))
    .sort((a, b) => b.time - a.time || a.index - b.index)
    .map((entry) => entry.event);
}
