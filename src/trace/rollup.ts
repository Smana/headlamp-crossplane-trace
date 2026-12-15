import {
  DEFAULT_STUCK_THRESHOLD_MS,
  isCalloutStatus,
  status as statusOf,
  worstStatus,
  type NodeStatus as ModelStatus,
  type StatusResult,
} from './status';
import type { K8sCondition, K8sEvent, TraceNode } from './types';

/**
 * Rolls a trace tree up into one status per node and finds the deepest node
 * that needs the user's attention.
 *
 * Each node carries two status vocabularies side by side until the views
 * that read the first one move to the second:
 *
 * - The v0.1 `status` and `ownStatus` (`'ready'`, `'failing'`, ...), which
 *   the list, the map and the badges still read.
 * - The nine-state `nodeStatus` and `ownNodeStatus` of `./status.ts`
 *   (`'Ready'`, `'Failing'`, ...), with `stale` and, when the node or
 *   something below it needs attention, `rootCause`.
 *
 * Pure: nothing is mutated, no React or Headlamp code is involved, and time
 * comes in through `RollupOptions.now`.
 */

/** A condition's `status`, as Kubernetes spells it. */
export type ConditionStatus = K8sCondition['status'];

/** What the trace knows about one node, worst first: the v0.1 statuses, which the list, the map and the badges read. */
export type NodeStatus = 'not-readable' | 'missing' | 'failing' | 'unknown' | 'ready';

/** The three groups the composite resource list sorts by. */
export type NodeHealth = 'unhealthy' | 'unknown' | 'healthy';

/** Condition types whose `status: "False"` means the object is failing, most telling first. */
export const FAILING_CONDITION_TYPES: readonly string[] = [
  'Ready',
  'Synced',
  'Available',
  'Progressing',
  'Accepted',
  'ResolvedRefs',
];

/** Condition types whose `status: "True"` means the object is healthy, whatever else is going on. */
const HEALTHY_CONDITION_TYPES: readonly string[] = ['Ready', 'Available', 'Accepted'];

/** A trace node with its own status, the status rolled up from its children, and the rolled-up children. */
export interface RolledUpNode {
  /** `apiVersion/kind/namespace/name`. */
  id: string;
  apiVersion: string;
  kind: string;
  name: string;
  /** Empty string for cluster-scoped resources. */
  namespace: string;
  uid?: string;
  presence: TraceNode['presence'];
  /** Events whose `involvedObject` is this node. */
  events: K8sEvent[];
  /** This node's own status when that is failing, missing or not readable; otherwise the first child's. */
  status: NodeStatus;
  /** The status of this node's own object, ignoring its children. */
  ownStatus: NodeStatus;
  /**
   * The nine-state status of this node, rolled up from its own object and its
   * children by `./status.ts`: the worst of them, with `Unknown` counting only
   * when nothing else is known. It is what the trace view explains.
   */
  nodeStatus: ModelStatus;
  /**
   * The nine-state status of this node's own object, ignoring its children.
   * `ownStatus` is its v0.1 counterpart, kept under its own name because the
   * map and the list still read that one.
   */
  ownNodeStatus: ModelStatus;
  /** Whether the status of this node or of anything below it describes an older spec than the object's. */
  stale: boolean;
  /**
   * The deepest node below or at this one that is in the worst state of this
   * subtree, when that state needs the user's attention (`Failing`, `Stuck`,
   * `Missing`, `Forbidden` or `Deleting`); absent otherwise.
   */
  rootCause?: RootCause;
  /** The `Ready` condition's status, when the object has one. */
  ready?: ConditionStatus;
  /** The `Synced` condition's status, when the object has one. */
  synced?: ConditionStatus;
  /** Why the node is not ready, when known. */
  reason?: string;
  message?: string;
  children: RolledUpNode[];
}

/** A node that needs the user's attention, and why. */
export interface RootCause {
  nodeId: string;
  kind: string;
  name: string;
  /** Empty string for cluster-scoped resources. */
  namespace: string;
  /** The nine-state status that makes the node the root cause: one of the callout statuses of `./status.ts`. */
  nodeStatus: ModelStatus;
  /**
   * The v0.1 status to show the node with, mapped from `nodeStatus` so that
   * the badges and colours of the trace view can name it: `Failing`, `Stuck`
   * and `Deleting` are `'failing'`, `Forbidden` is `'not-readable'`.
   */
  status: NodeStatus;
  reason?: string;
  message?: string;
  /** Node ids from the root's down to `nodeId`, so the trace view can expand exactly this path. */
  path: string[];
}

/** How to evaluate the nine-state statuses. */
export interface RollupOptions {
  /**
   * The current time in milliseconds since the epoch, from an injected
   * clock. Without it no elapsed time can be known, so a node that is not
   * failing and not Ready is `Progressing`, never `Stuck`.
   */
  now?: number;
  /** How long a node may stay not failing and not Ready before it is `Stuck`; ten minutes by default. */
  thresholdMs?: number;
}

/** The deepest node in a trace whose own object is failing, missing or not readable. */
export interface FailingLeaf {
  nodeId: string;
  kind: string;
  name: string;
  namespace: string;
  /** `'failing'`, `'missing'` or `'not-readable'`. */
  status: NodeStatus;
  reason?: string;
  message?: string;
  /** Node ids from the root's down to `nodeId`, so the trace view can expand exactly this path. */
  path: string[];
}

/**
 * The clock of a rollup that was given none: every elapsed time computed from
 * it is `NaN`, so no node is shown to be `Stuck`. `rollup` reads no clock of
 * its own; a caller that wants `Stuck` injects `RollupOptions.now`.
 */
const NO_CLOCK = Number.NaN;

/** The result of rolling up a trace tree. */
export interface TraceRollup {
  root: RolledUpNode;
  /** `root.status`, repeated for the composite resource list. */
  status: NodeStatus;
  /** The deepest failing, missing or not readable node, or `null` when the tree is healthy. */
  failingLeaf: FailingLeaf | null;
  /** `failingLeaf.path`, or `[]` when the tree is healthy. */
  failingPath: string[];
}

/** Whether a node with this status is failing, missing or not readable. */
export function isFailingStatus(status: NodeStatus): boolean {
  return status === 'failing' || status === 'missing' || status === 'not-readable';
}

/** How bad a status is: 0 for `ready` up to 4 for `not-readable`. Sort descending to list the worst first. */
export function statusSeverity(status: NodeStatus): number {
  switch (status) {
    case 'not-readable':
      return 4;
    case 'missing':
      return 3;
    case 'failing':
      return 2;
    case 'unknown':
      return 1;
    default:
      return 0;
  }
}

/** Groups a status for the composite resource list: failing, missing and not readable are all unhealthy. */
export function nodeHealth(status: NodeStatus): NodeHealth {
  if (isFailingStatus(status)) {
    return 'unhealthy';
  }
  return status === 'ready' ? 'healthy' : 'unknown';
}

/**
 * Rolls up a trace tree built by `buildTrace`.
 *
 * The status of a node's own object is:
 * - `'missing'` or `'not-readable'` when the object is absent or could not be read, or else, for a
 *   present object:
 * - `'failing'` when one of `FAILING_CONDITION_TYPES` has status `False`, or when no condition
 *   does but the object has a Warning event; an object that is explicitly healthy keeps its
 *   `ready` status even when an older Warning event is still listed. A failing node's `reason`
 *   and `message` come from its Warning event, when it has one, unless the failing condition
 *   already says the same thing, since an event names the concrete incident and such
 *   conditions usually only summarise it.
 * - `'ready'` when nothing is failing and either a `HEALTHY_CONDITION_TYPES` condition has status
 *   `True` or the object has no conditions at all, as `Service` and `ServiceAccount` never do.
 * - `'unknown'` otherwise, for example while the object is still being created.
 *
 * The rolled-up `status` of a node is its own status when that is failing, missing or not
 * readable, and otherwise the status of its first child that is, so that an unhealthy object
 * shows on every node above it. A child that is merely unknown does not change its parent.
 *
 * `failingLeaf` is the unhealthy node furthest from the root; when two are equally deep, the
 * first in the trace's child order.
 *
 * Alongside, every node gets the nine-state `nodeStatus` of `./status.ts`: the worst of its own
 * status and its children's, where a child that is merely `Unknown`, as a `Service` without
 * conditions is, does not make a `Ready` parent `Unknown`; a node is `Unknown` only when nothing
 * in its subtree is known. `rootCause` is the deepest node of the subtree that is in that worst
 * state, when that state needs the user's attention.
 */
export function rollup(root: TraceNode, options: RollupOptions = {}): TraceRollup {
  const now = options.now ?? NO_CLOCK;
  const rolledRoot = rollNode(root, now, options.thresholdMs ?? DEFAULT_STUCK_THRESHOLD_MS, []);
  const deepest = deepestUnhealthy(rolledRoot, []);

  if (!deepest) {
    return { root: rolledRoot, status: rolledRoot.status, failingLeaf: null, failingPath: [] };
  }

  const { node, path } = deepest;
  return {
    root: rolledRoot,
    status: rolledRoot.status,
    failingLeaf: {
      nodeId: node.id,
      kind: node.kind,
      name: node.name,
      namespace: node.namespace,
      status: node.ownStatus,
      ...(node.reason === undefined ? {} : { reason: node.reason }),
      ...(node.message === undefined ? {} : { message: node.message }),
      path,
    },
    failingPath: path,
  };
}

/** Rolls up one node and, recursively, its children. `ancestors` are the node ids from the root down to this node's parent. */
function rollNode(node: TraceNode, now: number, thresholdMs: number, ancestors: string[]): RolledUpNode {
  const own = evaluate(node);
  const children = node.children.map((child) => rollNode(child, now, thresholdMs, [...ancestors, node.id]));
  const unhealthyChild = children.find((child) => isFailingStatus(child.status));
  const model = statusOf(node, now, thresholdMs);
  const nodeStatus = rolledUpStatus(model.status, children);
  const path = [...ancestors, node.id];
  const rootCause = rootCauseOf(node, model, nodeStatus, path, children);

  return {
    id: node.id,
    apiVersion: node.apiVersion,
    kind: node.kind,
    name: node.name,
    namespace: node.namespace,
    ...(node.uid === undefined ? {} : { uid: node.uid }),
    presence: node.presence,
    events: node.events,
    status: isFailingStatus(own.status) ? own.status : (unhealthyChild?.status ?? own.status),
    ownStatus: own.status,
    nodeStatus,
    ownNodeStatus: model.status,
    stale: model.stale || children.some((child) => child.stale),
    ...(rootCause === undefined ? {} : { rootCause }),
    ...(own.ready === undefined ? {} : { ready: own.ready }),
    ...(own.synced === undefined ? {} : { synced: own.synced }),
    ...(own.reason === undefined ? {} : { reason: own.reason }),
    ...(own.message === undefined ? {} : { message: own.message }),
    children,
  };
}

/**
 * The nine-state status of a node from its own status and the rolled-up
 * statuses of its children: the worst of them by `./status.ts`, except that
 * `Unknown` only counts when nothing else is known. A child that is merely
 * `Unknown` therefore leaves a `Ready` parent `Ready`.
 */
function rolledUpStatus(own: ModelStatus, children: RolledUpNode[]): ModelStatus {
  const known = [own, ...children.map((child) => child.nodeStatus)].filter(
    (candidate): candidate is Exclude<ModelStatus, 'Unknown'> => candidate !== 'Unknown'
  );
  return known.length === 0 ? 'Unknown' : worstStatus(known[0], ...known.slice(1));
}

/**
 * The root cause of a node: the deepest node of its subtree whose rolled-up
 * status is the worst status of the subtree, when that status needs the
 * user's attention. The children in that state carry their own root cause,
 * which is the deepest such node below them; the first in child order wins
 * when two are equally deep, and the node itself is the cause when nothing
 * below it is in that state.
 */
function rootCauseOf(
  node: TraceNode,
  own: StatusResult,
  nodeStatus: ModelStatus,
  path: string[],
  children: RolledUpNode[]
): RootCause | undefined {
  if (!isCalloutStatus(nodeStatus)) {
    return undefined;
  }

  let deepest: RootCause | undefined;
  for (const child of children) {
    const candidate = child.rootCause;
    if (candidate && child.nodeStatus === nodeStatus && (deepest === undefined || candidate.path.length > deepest.path.length)) {
      deepest = candidate;
    }
  }
  if (deepest) {
    return deepest;
  }
  return {
    nodeId: node.id,
    kind: node.kind,
    name: node.name,
    namespace: node.namespace,
    nodeStatus,
    status: calloutStatusOf(nodeStatus),
    ...(own.reason === undefined ? {} : { reason: own.reason }),
    ...(own.message === undefined ? {} : { message: own.message }),
    path,
  };
}

/**
 * The v0.1 status that shows a callout status of `./status.ts`: the same
 * word for `Failing` and `Missing`, `'not-readable'` for `Forbidden`, and
 * `'failing'` for `Stuck` and `Deleting`, which v0.1 has no word for.
 */
export function calloutStatusOf(nodeStatus: ModelStatus): NodeStatus {
  switch (nodeStatus) {
    case 'Missing':
      return 'missing';
    case 'Forbidden':
      return 'not-readable';
    case 'Stuck':
    case 'Deleting':
    case 'Failing':
      return 'failing';
    default:
      return 'unknown';
  }
}

/** What the status of one node's own object is, and why. */
interface OwnStatus {
  status: NodeStatus;
  ready?: ConditionStatus;
  synced?: ConditionStatus;
  reason?: string;
  message?: string;
}

function evaluate(node: TraceNode): OwnStatus {
  const object = `${node.apiVersion} ${node.kind} "${node.name}"`;
  const where = node.namespace === '' ? ' (cluster-scoped)' : ` in namespace "${node.namespace}"`;

  if (node.presence === 'missing') {
    return {
      status: 'missing',
      reason: 'NotFound',
      message: `${object}${where} was not found in the cluster.`,
    };
  }

  if (node.presence === 'not-readable') {
    return {
      status: 'not-readable',
      reason: 'NotReadable',
      message:
        `${object}${where} could not be read: the current user is probably not allowed ` +
        `to get ${node.apiVersion} ${node.kind} (RBAC).`,
    };
  }

  const conditions = node.object?.status?.conditions ?? [];
  const ready = conditionOf(conditions, 'Ready')?.status;
  const synced = conditionOf(conditions, 'Synced')?.status;
  const known = {
    ...(ready === undefined ? {} : { ready }),
    ...(synced === undefined ? {} : { synced }),
  };
  const failing = failingCondition(conditions);

  if (failing) {
    return { status: 'failing', ...known, ...failureDetail(failing, latestWarningEvent(node.events)) };
  }

  if (HEALTHY_CONDITION_TYPES.some((type) => conditionOf(conditions, type)?.status === 'True')) {
    return { status: 'ready', ...known };
  }

  const warning = latestWarningEvent(node.events);
  if (warning) {
    return { status: 'failing', ...known, ...eventDetail(warning) };
  }

  if (conditions.length === 0) {
    return { status: 'ready', ...known };
  }

  // Still being created, or reporting only conditions the trace does not read: show the Ready one's own words.
  const pending = conditionOf(conditions, 'Ready');
  return {
    status: 'unknown',
    ...known,
    ...(pending?.reason === undefined ? {} : { reason: pending.reason }),
    ...(pending?.message === undefined ? {} : { message: pending.message }),
  };
}

/** The condition of a type, the first one when an object lists the type more than once. */
function conditionOf(conditions: K8sCondition[], type: string): K8sCondition | undefined {
  return conditions.find((condition) => condition.type === type);
}

/** The first of `FAILING_CONDITION_TYPES` with status `False`, which is the most telling one. */
function failingCondition(conditions: K8sCondition[]): K8sCondition | undefined {
  for (const type of FAILING_CONDITION_TYPES) {
    const condition = conditionOf(conditions, type);
    if (condition?.status === 'False') {
      return condition;
    }
  }
  return undefined;
}

/** The most recent Warning event of a node, by `lastTimestamp` or `firstTimestamp`; the last listed one when timestamps tie or are absent. */
function latestWarningEvent(events: K8sEvent[]): K8sEvent | undefined {
  let latest: K8sEvent | undefined;
  for (const event of events) {
    if (event.type !== 'Warning') {
      continue;
    }
    if (latest === undefined || eventTime(event) >= eventTime(latest)) {
      latest = event;
    }
  }
  return latest;
}

function eventTime(event: K8sEvent): string {
  return event.lastTimestamp ?? event.firstTimestamp ?? '';
}

/**
 * Why a failing node is failing: the Warning event's words, unless the condition already says
 * the same thing (its message contains the event's, or its reason is the event's).
 */
function failureDetail(condition: K8sCondition, event: K8sEvent | undefined): { reason?: string; message?: string } {
  const fromEvent = event ? eventDetail(event) : undefined;
  if (!fromEvent || condition.message?.includes(fromEvent.message) || fromEvent.reason === condition.reason) {
    return conditionDetail(condition);
  }
  return fromEvent;
}

/** A condition's reason and message, when it has either. */
function conditionDetail(condition: K8sCondition): { reason?: string; message?: string } {
  return {
    ...(condition.reason === undefined ? {} : { reason: condition.reason }),
    ...(condition.message === undefined ? {} : { message: condition.message }),
  };
}

/** An event's reason and message. An event without a reason is reported as a plain `Warning`. */
function eventDetail(event: K8sEvent): { reason: string; message: string } {
  const reason = event.reason ?? 'Warning';
  return { reason, message: event.message ?? reason };
}

/** The unhealthy node furthest from the root, with the path down to it; `null` when there is none. */
function deepestUnhealthy(node: RolledUpNode, ancestors: string[]): { node: RolledUpNode; path: string[] } | null {
  const path = [...ancestors, node.id];
  let deepest = isFailingStatus(node.ownStatus) ? { node, path } : null;

  for (const child of node.children) {
    const candidate = deepestUnhealthy(child, path);
    if (candidate && (deepest === null || candidate.path.length > deepest.path.length)) {
      deepest = candidate;
    }
  }

  return deepest;
}
