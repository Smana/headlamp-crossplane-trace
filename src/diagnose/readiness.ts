import { nodeId } from '../trace/build';
import type { RolledUpNode } from '../trace/rollup';
import type { K8sCondition, K8sObject } from '../trace/types';
import type { Diagnosis, DiagnosisContext, Rule } from './index';

/**
 * The readiness and staleness rules: findings about a node whose reported
 * status does not match what the cluster shows, or describes an older spec
 * than the object's, or whose controller has stopped watching it.
 *
 * Each rule is pure: it reads the node and the objects of
 * `DiagnosisContext.relatedObjects` (the node's own `K8sObject` among them)
 * and mutates nothing. No React or Headlamp code is involved.
 */

/** The label Crossplane puts on a composed resource, with its name in the composition. */
const COMPOSED_RESOURCE_NAME_LABEL = 'crossplane.io/composed-resource-name';

/** The reason of `Responsive=False` while the managed resource controller's watch circuit is open. */
const CIRCUIT_OPEN_REASON = 'WatchCircuitOpen';

/** How a composite's `Ready=False` condition words the list of composed resources that are not Ready. */
const UNREADY_RESOURCES = /Unready resources:\s*([^\n]*)/i;

/**
 * A composite lists a composed resource as unready although that resource is
 * Ready: nothing reports the composed resource's readiness back to the
 * composition, as happens when the composition has no `function-auto-ready`
 * step and its function never sets the condition.
 */
export const readinessNotReportedRule: Rule = (node, ctx) => {
  if (node.ready !== 'False') {
    return [];
  }

  const composite = `${node.kind}/${node.name}`;
  const diagnoses: Diagnosis[] = [];
  for (const resource of unreadyResources(node.message)) {
    const child = node.children.find(
      (candidate) =>
        isListedResource(candidate, resource, ctx) && (candidate.nodeStatus === 'Ready' || candidate.ready === 'True')
    );
    if (child === undefined) {
      continue;
    }
    const composed = `${child.kind}/${child.name}`;
    const hint = `Hint: add the function-auto-ready step to the composition, or have the composition function set the composed resource's Ready condition with READY_TRUE, so ${composite} stops listing ${resource} as unready.`;
    diagnoses.push({
      code: 'ReadinessNotReported',
      severity: 'warn',
      title: 'Readiness not reported.',
      detail: `${composite} lists ${resource} (${composed}) as unready, but ${composed} is Ready: nothing reports that readiness back to the composite. Use function-auto-ready or READY_TRUE in the composition so it does.`,
      evidence: [
        `Unready resources: ${resource}`,
        `Status of ${composed}: ${child.nodeStatus}`,
        hint,
      ],
    });
  }
  return diagnoses;
};

/**
 * A node whose status describes an older spec than its object's: the rollup
 * marked it stale, or one of the conditions of its cluster object reports an
 * `observedGeneration` below `metadata.generation`. The status may change at
 * the next reconcile, so it does not yet explain the current spec.
 */
export const staleStatusRule: Rule = (node, ctx) => {
  const object = ownObject(node, ctx);
  const generation = object?.metadata.generation;
  const stale = oldestObserved(object?.status?.conditions, generation);
  if (!node.stale && stale === undefined) {
    return [];
  }

  return [
    {
      code: 'StaleStatus',
      severity: 'warn',
      title: 'Status out of date.',
      detail: `${node.kind}/${node.name} changed after the status it reports was observed, so the status describes an earlier spec and may change at the next reconciliation. Wait for the resource to be reconciled before acting on what its status says.`,
      evidence: [
        ...(node.stale ? ['The trace marks this resource stale: a Ready or Synced condition observed an earlier generation.'] : []),
        ...(generation === undefined ? [] : [`Generation: ${generation}`]),
        ...(stale === undefined ? [] : [`Observed generation: ${stale.observedGeneration} (${stale.type})`]),
      ],
    },
  ];
};

/**
 * The managed resource controller stopped watching the node's resource
 * because it changed too often in a short time (`Responsive=False` with
 * reason `WatchCircuitOpen`). The condition is transient and not a failure
 * of the resource, which is why the status model does not mark it Failing.
 */
export const circuitOpenRule: Rule = (node, ctx) => {
  const message = circuitOpenMessage(node, ownObject(node, ctx));
  if (message === undefined) {
    return [];
  }

  const composite = `${node.kind}/${node.name}`;
  const noisy = noisyResource(message);
  return [
    {
      code: 'CircuitOpen',
      severity: 'error',
      title: 'Watch circuit open.',
      detail: `The controller of ${composite} opened its watch circuit because ${composite} changed too often in a short time${
        noisy === undefined ? '' : ` (the noisy resource is ${noisy})`
      }. This is transient and not a failure of the resource: the controller reconciles it again once the changes settle.`,
      evidence: [
        'Condition: Responsive=False',
        `Reason: ${CIRCUIT_OPEN_REASON}`,
        `Message: ${message}`,
        ...(noisy === undefined ? [] : [`Noisy resource: ${noisy}`]),
      ],
    },
  ];
};

/** The readiness and staleness rules, in the order that diagnoses a node: unreported readiness, then staleness, then the watch circuit. */
export const READINESS_RULES: readonly Rule[] = [readinessNotReportedRule, staleStatusRule, circuitOpenRule];

/** The resources a `Ready=False` condition lists after `Unready resources:`, in the message's order; nothing when it lists none. */
function unreadyResources(message: string | undefined): string[] {
  const list = message === undefined ? undefined : UNREADY_RESOURCES.exec(message)?.[1];
  if (list === undefined) {
    return [];
  }
  return list
    .split(/[,;]/)
    .map((resource) => resource.trim().replace(/\.+$/, '').trim())
    .filter((resource) => resource !== '');
}

/** Whether `child` is the composed resource a composite lists as `resource`: by that resource name, or by its name in the composition. */
function isListedResource(child: RolledUpNode, resource: string, ctx: DiagnosisContext): boolean {
  if (child.name === resource) {
    return true;
  }
  return (ctx.relatedObjects ?? []).some(
    (object) => isObjectOf(child, object) && object.metadata.labels?.[COMPOSED_RESOURCE_NAME_LABEL] === resource
  );
}

/**
 * The node's own cluster object among the related objects: the first one
 * with the node's identity, `apiVersion/kind/namespace/name`.
 */
function ownObject(node: RolledUpNode, ctx: DiagnosisContext): K8sObject | undefined {
  return ctx.relatedObjects?.find((object) => isObjectOf(node, object));
}

function isObjectOf(node: Pick<RolledUpNode, 'id'>, object: K8sObject): boolean {
  return nodeId(object.apiVersion, object.kind, object.metadata.namespace ?? '', object.metadata.name) === node.id;
}

/** The condition that observed the earliest generation below `generation`; undefined when `generation` is unknown or every condition observed it or a later one. */
function oldestObserved(conditions: readonly K8sCondition[] | undefined, generation: number | undefined): K8sCondition | undefined {
  if (conditions === undefined || generation === undefined) {
    return undefined;
  }
  let oldest: K8sCondition | undefined;
  for (const condition of conditions) {
    const observed = condition.observedGeneration;
    if (observed !== undefined && observed < generation && (oldest === undefined || observed < (oldest.observedGeneration ?? 0))) {
      oldest = condition;
    }
  }
  return oldest;
}

/** The message of the node's `Responsive=False` / `WatchCircuitOpen` condition; the node's own message when only its reason says so. */
function circuitOpenMessage(node: RolledUpNode, object: K8sObject | undefined): string | undefined {
  const condition = object?.status?.conditions?.find(
    (candidate) => candidate.type === 'Responsive' && candidate.status === 'False' && candidate.reason === CIRCUIT_OPEN_REASON
  );
  if (condition !== undefined) {
    return condition.message ?? '';
  }
  return node.reason === CIRCUIT_OPEN_REASON ? (node.message ?? '') : undefined;
}

/**
 * The noisy watched resource a `WatchCircuitOpen` message names, in any of
 * the forms Kubernetes tools write a resource in, such as
 * `example.org/v1 Database "db"`, `Database "db" in namespace "demo"`,
 * `Database.example.org/db` or `Database/db`; a quoted name on its own;
 * undefined when the message names none.
 */
function noisyResource(message: string): string | undefined {
  const kindAndName = /\b([A-Z][A-Za-z0-9]*)\s+"([^"]+)"/.exec(message);
  if (kindAndName) {
    return `${kindAndName[1]}/${kindAndName[2]}`;
  }
  const qualified = /\b([A-Z][A-Za-z0-9]*)(?:\.[a-z0-9.-]+)?\/([A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?)/.exec(message);
  if (qualified) {
    return `${qualified[1]}/${qualified[2]}`;
  }
  const quoted = /"([^"]+)"/.exec(message);
  return quoted === null ? undefined : quoted[1];
}
