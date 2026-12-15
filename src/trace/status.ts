import type { K8sCondition, K8sEvent, K8sObject, TraceNode } from './types';

/**
 * The status model of a trace node: why a composite resource, or one of its
 * composed resources, is not Ready.
 *
 * Pure: nothing is mutated, no React or Headlamp code is involved, and time
 * comes in as `now` instead of being read from the clock.
 */

/**
 * The status of a node, evaluated in this order by `status`; the first row
 * that applies wins.
 *
 * - `Missing`: the API returned 404.
 * - `Forbidden`: the API returned 403.
 * - `Paused`: reconciliation is paused.
 * - `Deleting`: the object has a `metadata.deletionTimestamp`.
 * - `Failing`: a condition of a failing type is `False`, or a Warning event
 *   is newer than the last `Ready` transition.
 * - `Stuck`: not failing and not Ready for longer than the stuck threshold.
 * - `Progressing`: not failing and not Ready within the stuck threshold.
 * - `Ready`: the `Ready` condition is `True` (and `Synced` is `True` too, or
 *   the kind has no `Synced` condition).
 * - `Unknown`: none of the above, for example no conditions at all.
 */
export type NodeStatus =
  | 'Missing'
  | 'Forbidden'
  | 'Paused'
  | 'Deleting'
  | 'Failing'
  | 'Stuck'
  | 'Progressing'
  | 'Ready'
  | 'Unknown';

/** The result of evaluating a node: its status, whether that status describes an older spec, and why when known. */
export interface StatusResult {
  status: NodeStatus;
  /**
   * A `Synced` or `Ready` condition reports an `observedGeneration` below the
   * object's `metadata.generation`: the status describes an older spec and
   * the next reconcile may change it. The status itself is kept.
   */
  stale: boolean;
  /** The reason of the condition or event that decided the status, when it has one. */
  reason?: string;
  /** The message of the condition or event that decided the status, when it has one. */
  message?: string;
}

/** How long a node may stay not failing and not Ready before it is `Stuck`: ten minutes. */
export const DEFAULT_STUCK_THRESHOLD_MS = 600_000;

/** The annotation that pauses the reconciliation of a Crossplane resource. */
export const PAUSED_ANNOTATION = 'crossplane.io/paused';

/** The reason Crossplane puts on the `Synced` condition of a paused resource. */
const PAUSED_REASON = 'ReconcilePaused';

/**
 * The reason of a `Responsive=False` condition that only says the managed
 * resource controller's watch circuit is open. It is transient and not a
 * failure of the resource, so it never makes a node `Failing`.
 */
const CIRCUIT_OPEN_REASON = 'WatchCircuitOpen';

/** The reason Crossplane puts on `Ready=False` while a composite is still being composed. */
const CREATING_REASON = 'Creating';

/**
 * The condition types that play the role of Crossplane's `Ready` and `Synced`
 * on kinds that do not have them, most telling first. A `Deployment` reports
 * `Available` and `Progressing`, a gateway API route `Accepted`; they are read
 * onto the same states as `Ready` and `Synced`. A kind with no `Synced`
 * condition is Ready when its `Ready` condition alone is `True`.
 */
const READY_TYPES: readonly string[] = ['Ready', 'Available', 'Accepted'];
const SYNCED_TYPES: readonly string[] = ['Synced', 'Progressing'];

/**
 * The status of one node of a trace tree, evaluated in the order of `NodeStatus`.
 *
 * `now` is the current time in milliseconds since the epoch, from an injected
 * clock. `thresholdMs` is how long a node may stay not failing and not Ready
 * before it is `Stuck`; it defaults to ten minutes. A node whose status was
 * decided by a condition or an event carries that condition's or event's
 * `reason` and `message`.
 */
export function status(node: TraceNode, now: number, thresholdMs: number = DEFAULT_STUCK_THRESHOLD_MS): StatusResult {
  return { ...evaluate(node, now, thresholdMs), stale: isStale(node.object) };
}

/** Whether a node with this status needs the user's attention: it is failing, stuck, missing, forbidden or being deleted. */
export function isCalloutStatus(s: NodeStatus): boolean {
  return s === 'Failing' || s === 'Stuck' || s === 'Missing' || s === 'Forbidden' || s === 'Deleting';
}

/**
 * How bad a status is: 0 for the worst, `Ready` for the best. Lower is worse;
 * sort ascending to list the worst first.
 *
 * The order is not the evaluation order: a node that is `Paused` is evaluated
 * before one that is `Failing`, because the pause explains the failure, but
 * between two nodes the failing one is the worse.
 */
const RANK_WORST_FIRST: readonly NodeStatus[] = [
  'Missing',
  'Forbidden',
  'Failing',
  'Stuck',
  'Deleting',
  'Progressing',
  'Unknown',
  'Paused',
  'Ready',
];

/** The rank of a status: 0 for the worst (`Missing`) up to 8 for the best (`Ready`). */
export function statusRank(s: NodeStatus): number {
  const rank = RANK_WORST_FIRST.indexOf(s);
  if (rank < 0) {
    throw new Error(`unknown status: ${s}`);
  }
  return rank;
}

/** The worst of the statuses, by `statusRank`. */
export function worstStatus(s: NodeStatus, ...rest: NodeStatus[]): NodeStatus {
  let worst = s;
  for (const other of rest) {
    if (statusRank(other) < statusRank(worst)) {
      worst = other;
    }
  }
  return worst;
}

/** Everything but `stale`, which is independent of the status. */
type Evaluation = Omit<StatusResult, 'stale'>;

function evaluate(node: TraceNode, now: number, thresholdMs: number): Evaluation {
  const object = `${node.apiVersion} ${node.kind} "${node.name}"`;
  const where = node.namespace === '' ? ' (cluster-scoped)' : ` in namespace "${node.namespace}"`;

  if (node.presence === 'missing') {
    return {
      status: 'Missing',
      reason: 'NotFound',
      message: `${object}${where} was not found in the cluster.`,
    };
  }

  if (node.presence === 'not-readable') {
    // Only a 403 is Forbidden. Any other error, such as a 500 or a kind the
    // API server does not serve, says nothing about the permissions.
    const error = node.fetchError;
    if (error !== undefined && error.code !== 403) {
      return { status: 'Unknown', message: error.message };
    }
    return {
      status: 'Forbidden',
      reason: 'Forbidden',
      message:
        `${object}${where} could not be read: the current user is probably not allowed ` +
        `to get ${node.apiVersion} ${node.kind} (RBAC).`,
    };
  }

  // Present without an object: nothing is known about it.
  if (node.object === undefined) {
    return { status: 'Unknown' };
  }
  const { metadata } = node.object;
  const conditions = node.object.status?.conditions ?? [];
  const ready = conditionOf(conditions, READY_TYPES);
  const synced = conditionOf(conditions, SYNCED_TYPES);

  // Paused: the reconciler is paused, whatever the conditions say.
  if (metadata.annotations?.[PAUSED_ANNOTATION] === 'true') {
    return {
      status: 'Paused',
      reason: PAUSED_REASON,
      message: `Reconciliation is paused by the "${PAUSED_ANNOTATION}" annotation.`,
    };
  }
  if (synced?.reason === PAUSED_REASON) {
    return { status: 'Paused', ...conditionDetail(synced) };
  }
  if (Array.isArray(node.object.spec?.managementPolicies) && node.object.spec.managementPolicies.length === 0) {
    return {
      status: 'Paused',
      reason: 'EmptyManagementPolicies',
      message: `${object} manages nothing: its spec.managementPolicies is empty.`,
    };
  }

  // Deleting: the object is going away; its conditions no longer matter.
  if (metadata.deletionTimestamp !== undefined) {
    return {
      status: 'Deleting',
      reason: 'Deleting',
      message: `${object}${where} is being deleted.`,
    };
  }

  // Failing: a failing condition, or else a Warning event newer than the last Ready transition.
  const warning = newerWarningEvent(node.events, ready);
  const failure = failingCondition(conditions, synced, ready);
  if (failure) {
    return { status: 'Failing', ...failureDetail(failure, warning) };
  }
  if (warning) {
    return { status: 'Failing', ...eventDetail(warning) };
  }

  // Not Ready yet: either explicitly Creating, or with no Ready condition while Synced is True.
  const pending =
    ready?.status === 'False' && ready.reason === CREATING_REASON
      ? ready
      : ready === undefined && synced?.status === 'True'
        ? synced
        : undefined;
  if (pending) {
    return { ...pendingStatus(pending, metadata, now, thresholdMs), ...conditionDetail(pending) };
  }

  // Ready: Ready=True, and Synced=True too unless the kind has no Synced condition.
  if (ready?.status === 'True' && (synced === undefined || synced.status === 'True')) {
    return { status: 'Ready' };
  }

  // Unknown: no conditions at all, or none of them said anything the model reads.
  return { status: 'Unknown', ...conditionDetail(ready) };
}

/** The first condition of one of `types`, when an object lists several of them. */
function conditionOf(conditions: K8sCondition[], types: readonly string[]): K8sCondition | undefined {
  for (const type of types) {
    const condition = conditions.find((candidate) => candidate.type === type);
    if (condition) {
      return condition;
    }
  }
  return undefined;
}

/**
 * The condition that makes a node Failing, most telling first: `Synced=False`,
 * then `Ready=False` for a reason other than `Creating`, then
 * `Responsive=False` unless the watch circuit is open.
 */
function failingCondition(
  conditions: K8sCondition[],
  synced: K8sCondition | undefined,
  ready: K8sCondition | undefined
): K8sCondition | undefined {
  if (synced?.status === 'False') {
    return synced;
  }
  if (ready?.status === 'False' && ready.reason !== CREATING_REASON) {
    return ready;
  }
  const responsive = conditions.find((condition) => condition.type === 'Responsive');
  return responsive?.status === 'False' && responsive.reason !== CIRCUIT_OPEN_REASON ? responsive : undefined;
}

/** A Warning event of the node that is newer than the last `Ready` transition; any Warning event when there is no `Ready` transition to compare with. */
function newerWarningEvent(events: K8sEvent[], ready: K8sCondition | undefined): K8sEvent | undefined {
  const transition = timeOf(ready?.lastTransitionTime);
  let newest: K8sEvent | undefined;
  for (const event of events) {
    if (event.type !== 'Warning') {
      continue;
    }
    const at = eventTime(event);
    // An event without a timestamp cannot be shown to be newer than a transition.
    if (transition !== undefined && (at === undefined || at <= transition)) {
      continue;
    }
    if (newest === undefined || (at ?? 0) >= (eventTime(newest) ?? 0)) {
      newest = event;
    }
  }
  return newest;
}

/**
 * Why a failing node is failing: the Warning event's words, unless the
 * condition already says the same thing (its message contains the event's, or
 * its reason is the event's).
 */
function failureDetail(condition: K8sCondition, event: K8sEvent | undefined): { reason?: string; message?: string } {
  const fromEvent = event ? eventDetail(event) : undefined;
  if (!fromEvent || condition.message?.includes(fromEvent.message) || fromEvent.reason === condition.reason) {
    return conditionDetail(condition);
  }
  return fromEvent;
}

/** `Stuck` or `Progressing`, by how long the condition has been unchanged. */
function pendingStatus(
  condition: K8sCondition,
  metadata: K8sObject['metadata'],
  now: number,
  thresholdMs: number
): Pick<Evaluation, 'status'> {
  const since = timeOf(condition.lastTransitionTime) ?? timeOf(metadata.creationTimestamp);
  // Without any timestamp the elapsed time is unknown, and unknown is not stuck.
  const elapsed = since === undefined ? 0 : Math.max(0, now - since);
  return elapsed > thresholdMs ? { status: 'Stuck' } : { status: 'Progressing' };
}

/** Whether a `Synced` or `Ready` condition (or an alias of either) observed a generation below the object's. */
function isStale(object: K8sObject | undefined): boolean {
  const generation = object?.metadata.generation;
  if (object === undefined || generation === undefined) {
    return false;
  }
  return (object.status?.conditions ?? []).some((condition) => {
    const isRead = READY_TYPES.includes(condition.type) || SYNCED_TYPES.includes(condition.type);
    return isRead && condition.observedGeneration !== undefined && condition.observedGeneration < generation;
  });
}

/** A condition's reason and message, when it has either. */
function conditionDetail(condition: K8sCondition | undefined): { reason?: string; message?: string } {
  if (condition === undefined) {
    return {};
  }
  return {
    ...(condition.reason === undefined ? {} : { reason: condition.reason }),
    ...(condition.message === undefined ? {} : { message: condition.message }),
  };
}

/** The time of an event, by `lastTimestamp`, `firstTimestamp` or `eventTime`, in milliseconds since the epoch. */
function eventTime(event: K8sEvent): number | undefined {
  return timeOf(event.lastTimestamp ?? event.firstTimestamp ?? event.eventTime);
}

/** An event's reason and message. An event without a reason is reported as a plain `Warning`. */
function eventDetail(event: K8sEvent): { reason: string; message: string } {
  const reason = event.reason ?? 'Warning';
  return { reason, message: event.message ?? reason };
}

/** An RFC 3339 timestamp in milliseconds since the epoch, or `undefined` when absent or unparseable. */
function timeOf(timestamp: string | undefined): number | undefined {
  if (timestamp === undefined) {
    return undefined;
  }
  const time = Date.parse(timestamp);
  return Number.isNaN(time) ? undefined : time;
}
