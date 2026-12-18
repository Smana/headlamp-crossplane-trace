import type { RolledUpNode } from '../trace/rollup';
import { DEFAULT_STUCK_THRESHOLD_MS } from '../trace/status';
import type { K8sObject } from '../trace/types';
import type { DiagnosisContext, Rule } from './index';

/**
 * The deletion rule family of the diagnosis engine: why a resource that is
 * being deleted has not gone away yet.
 *
 * The rules read the node's own cluster object, and the `Usage` and
 * `ClusterUsage` objects that may hold it, from `ctx.relatedObjects`, since a
 * `RolledUpNode` carries only statuses. They say nothing about a node whose own
 * object is not going away.
 *
 * Pure: nothing is mutated, no React or Headlamp code is involved, and time
 * comes in through `DiagnosisContext.now`.
 */

/** The label that marks a resource a `Usage` or `ClusterUsage` keeps in use, so it is not deleted. */
export const IN_USE_LABEL = 'crossplane.io/in-use';

/** The kinds of the Crossplane v2 resources that hold another resource in use. */
const USAGE_KINDS: readonly string[] = ['Usage', 'ClusterUsage'];

/** Where the deletion policy is read, most telling first: `status.crossplane.deletionPolicy` (Crossplane v2.5), then the spec. */
const POLICY_SOURCES = {
  reported: 'status.crossplane.deletionPolicy',
  declared: 'spec.deletionPolicy',
} as const;

/** What the well-known deletion policies mean for the user. */
const POLICY_MEANING: Readonly<Record<string, string>> = {
  Delete: 'Crossplane deletes it from the provider once nothing blocks the deletion.',
  Orphan: 'Crossplane leaves it in the provider; it must be removed by hand.',
};

/**
 * A resource is being deleted but a `Usage` or `ClusterUsage` holds it: it
 * carries the `crossplane.io/in-use` label, or a usage in `ctx.relatedObjects`
 * selects it in `spec.of`. One diagnosis per usage that holds it; one naming
 * the label alone when no such usage is among the related objects.
 */
export const blockedByUsageRule: Rule = (node, ctx) => {
  const object = objectOf(node, ctx);
  if (!isDeleting(node, object)) {
    return [];
  }

  const inUse = object?.metadata.labels?.[IN_USE_LABEL];
  const usages = usagesHolding(node, ctx);
  if (inUse === undefined && usages.length === 0) {
    return [];
  }

  const evidence = [
    `Status: ${node.nodeStatus}`,
    ...(inUse === undefined ? [] : [`Label: ${IN_USE_LABEL}=${inUse}`]),
  ];
  if (usages.length === 0) {
    return [
      {
        code: 'BlockedByUsage',
        severity: 'error',
        title: 'Deletion is blocked by a usage.',
        detail:
          `${describe(node)} is being deleted but carries the ` +
          `"${IN_USE_LABEL}" label: a Usage or ClusterUsage that is not among the related objects still needs it, ` +
          'so it is removed only when that usage is deleted.',
        evidence,
      },
    ];
  }

  return usages.map((usage) => ({
    code: 'BlockedByUsage',
    severity: 'error',
    title: 'Deletion is blocked by a usage.',
    detail: usage.by
      ? `${describe(node)} is being deleted but ` +
        `${describe(usage)} still needs it for ${describe(usage.by)}. ` +
        `It is removed once that usage, or the ${usage.by.kind} that needs it, is deleted.`
      : `${describe(node)} is being deleted but ` +
        `${describe(usage)} still needs it. It is removed once that usage is deleted.`,
    evidence: [...evidence, resourceLine('Usage', usage), ...(usage.by ? [resourceLine('In use by', usage.by)] : [])],
  }));
};

/**
 * A resource has been deleting for longer than the stuck threshold and still
 * has finalizers: a controller has not yet done its cleanup. Without
 * `ctx.now` no elapsed time can be known, so the rule says nothing.
 */
export const finalizerWaitRule: Rule = (node, ctx) => {
  const object = objectOf(node, ctx);
  const deletionTimestamp = object?.metadata.deletionTimestamp;
  const finalizers = object === undefined ? [] : finalizersOf(object);
  const deletedAt = timeOf(deletionTimestamp);
  if (object === undefined || deletedAt === undefined || ctx.now === undefined || finalizers.length === 0) {
    return [];
  }

  const thresholdMs = ctx.stuckThresholdMs ?? DEFAULT_STUCK_THRESHOLD_MS;
  const elapsedMs = ctx.now - deletedAt;
  if (elapsedMs <= thresholdMs) {
    return [];
  }

  const count = finalizers.length;
  return [
    {
      code: 'FinalizerWait',
      severity: 'warn',
      title: `Waiting for ${count} finalizer${count === 1 ? '' : 's'}.`,
      detail:
        `${describe(node)} has been deleting for ` +
        `${formatDuration(elapsedMs)}, longer than the threshold of ${formatDuration(thresholdMs)}, and still has ` +
        `${count} finalizer${count === 1 ? '' : 's'}: ${finalizers.join(', ')}. ` +
        'Kubernetes removes it only once every finalizer has been removed.',
      evidence: [
        `Status: ${node.nodeStatus}`,
        `Deletion requested: ${deletionTimestamp}`,
        `Deleting for: ${formatDuration(elapsedMs)}`,
        `Threshold: ${formatDuration(thresholdMs)}`,
        ...finalizers.map((finalizer) => `Finalizer: ${finalizer}`),
      ],
    },
  ];
};

/**
 * A resource is being deleted and declares a deletion policy, read from
 * `status.crossplane.deletionPolicy` (Crossplane v2.5) or `spec.deletionPolicy`.
 * It is information: it tells the user what will happen to the resource in
 * the provider.
 */
export const deletionPolicyRule: Rule = (node, ctx) => {
  const object = objectOf(node, ctx);
  if (object === undefined || !isDeleting(node, object)) {
    return [];
  }

  const reported = record(record(object.status)?.crossplane)?.deletionPolicy;
  const declared = record(object.spec)?.deletionPolicy;
  const policy =
    typeof reported === 'string'
      ? { value: reported, source: POLICY_SOURCES.reported }
      : typeof declared === 'string'
        ? { value: declared, source: POLICY_SOURCES.declared }
        : undefined;
  if (policy === undefined) {
    return [];
  }

  return [
    {
      code: 'DeletionPolicy',
      severity: 'info',
      title: `Deletion policy: ${policy.value}.`,
      detail:
        `${describe(node)} is being deleted with ` +
        `deletion policy ${policy.value}. ` +
        (POLICY_MEANING[policy.value] ?? `Crossplane applies the "${policy.value}" policy when it removes the resource.`),
      evidence: [
        `Status: ${node.nodeStatus}`,
        `Deletion policy: ${policy.value}`,
        `Read from: ${policy.source}`,
        ...(node.reason === undefined ? [] : [`Reason: ${node.reason}`]),
        ...(node.message === undefined ? [] : [`Message: ${node.message}`]),
      ],
    },
  ];
};

/** The deletion rule family, in the order a caller registers it: what blocks the deletion first, then the wait, then the policy. */
export const DELETION_RULES: readonly Rule[] = [blockedByUsageRule, finalizerWaitRule, deletionPolicyRule];

/**
 * Whether the node's own object is going away: by its `metadata.deletionTimestamp`
 * when the context lists the object, otherwise by its status. A node whose
 * status is `Deleting` only because a composed resource below it is being
 * deleted is not itself being deleted.
 */
function isDeleting(node: RolledUpNode, object: K8sObject | undefined): boolean {
  if (object !== undefined) {
    return object.metadata.deletionTimestamp !== undefined;
  }
  return node.ownNodeStatus === 'Deleting' || node.nodeStatus === 'Deleting';
}

/** The node's own cluster object in `ctx.relatedObjects`: same apiVersion, kind, namespace and name. */
function objectOf(node: RolledUpNode, ctx: DiagnosisContext): K8sObject | undefined {
  return ctx.relatedObjects?.find(
    (object) =>
      object.apiVersion === node.apiVersion &&
      object.kind === node.kind &&
      object.metadata.name === node.name &&
      (object.metadata.namespace ?? '') === node.namespace
  );
}

/** A resource that a `spec.of` or `spec.by` selects. */
interface SelectedResource {
  apiVersion: string;
  kind: string;
  name: string;
  /** Absent for a cluster-scoped resource, or when the usage does not name it. */
  namespace?: string;
}

/** A `Usage` or `ClusterUsage` whose `spec.of` selects the node, with the `spec.by` resource that needs it, when it has one. */
interface HoldingUsage extends SelectedResource {
  by?: SelectedResource;
}

/** The `Usage` and `ClusterUsage` objects in `ctx.relatedObjects` whose `spec.of` selects the node's resource. */
function usagesHolding(node: RolledUpNode, ctx: DiagnosisContext): HoldingUsage[] {
  const holdings: HoldingUsage[] = [];
  for (const object of ctx.relatedObjects ?? []) {
    if (!USAGE_KINDS.includes(object.kind)) {
      continue;
    }
    const spec = record(object.spec);
    // A namespaced Usage selects resources in its own namespace; a ClusterUsage names the namespace itself.
    const namespace = object.metadata.namespace;
    const of = selectedResource(record(spec?.of), namespace);
    if (of === undefined || !selects(of, node)) {
      continue;
    }
    const by = selectedResource(record(spec?.by), namespace);
    holdings.push({
      apiVersion: object.apiVersion,
      kind: object.kind,
      name: object.metadata.name,
      ...(object.metadata.namespace === undefined ? {} : { namespace: object.metadata.namespace }),
      ...(by === undefined ? {} : { by }),
    });
  }
  return holdings;
}

/** The resource a `spec.of` or `spec.by` selects: `resourceRef` by name, or `resourceSelector`, in `defaultNamespace` when it names none. */
function selectedResource(
  selector: Record<string, unknown> | undefined,
  defaultNamespace: string | undefined
): SelectedResource | undefined {
  const ref = record(selector?.resourceRef) ?? record(selector?.resourceSelector);
  const { apiVersion, kind } = selector ?? {};
  const name = ref?.name;
  if (typeof apiVersion !== 'string' || typeof kind !== 'string' || typeof name !== 'string') {
    return undefined;
  }
  const namespace = ref?.namespace ?? selector?.namespace ?? defaultNamespace;
  return { apiVersion, kind, name, ...(typeof namespace === 'string' ? { namespace } : {}) };
}

/** Whether a usage's `spec.of` selects the node's resource: same apiVersion, kind and name, and the same namespace when it names one. */
function selects(resource: SelectedResource, node: RolledUpNode): boolean {
  return (
    resource.apiVersion === node.apiVersion &&
    resource.kind === node.kind &&
    resource.name === node.name &&
    (resource.namespace === undefined || resource.namespace === node.namespace)
  );
}

/** The string finalizers of an object; anything else under `metadata.finalizers` is ignored. */
function finalizersOf(object: K8sObject): string[] {
  const finalizers: unknown = object.metadata.finalizers;
  return Array.isArray(finalizers) ? finalizers.filter((finalizer): finalizer is string => typeof finalizer === 'string') : [];
}

/** `Kind/name in namespace <namespace>`, or `Kind/name (cluster-scoped)` for a cluster-scoped resource, whose namespace is empty or absent. */
function describe(resource: Pick<SelectedResource, 'kind' | 'name'> & { namespace?: string }): string {
  return `${resource.kind}/${resource.name}${!resource.namespace ? ' (cluster-scoped)' : ` in namespace ${resource.namespace}`}`;
}

/** `<label>: <apiVersion> <kind> "<name>" in namespace "<namespace>"`, or ` (cluster-scoped)`, as the rollup spells a resource. */
function resourceLine(label: string, resource: SelectedResource): string {
  const where = resource.namespace === undefined ? ' (cluster-scoped)' : ` in namespace "${resource.namespace}"`;
  return `${label}: ${resource.apiVersion} ${resource.kind} "${resource.name}"${where}`;
}

/** An object with string keys, or undefined for anything else, arrays included. */
function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

/** A Kubernetes timestamp in milliseconds since the epoch; undefined when absent or unparseable. */
function timeOf(timestamp: string | undefined): number | undefined {
  if (timestamp === undefined) {
    return undefined;
  }
  const ms = Date.parse(timestamp);
  return Number.isNaN(ms) ? undefined : ms;
}

/** A duration in whole seconds, minutes or hours and minutes, as a user reads it: `45 seconds`, `10 minutes`, `1 hour 5 minutes`. */
function formatDuration(ms: number): string {
  const seconds = Math.floor(ms / 1000);
  if (seconds < 60) {
    return `${seconds} second${seconds === 1 ? '' : 's'}`;
  }
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) {
    return `${minutes} minute${minutes === 1 ? '' : 's'}`;
  }
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return `${hours} hour${hours === 1 ? '' : 's'}${rest === 0 ? '' : ` ${rest} minute${rest === 1 ? '' : 's'}`}`;
}
