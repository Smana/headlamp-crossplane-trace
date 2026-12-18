import type { RolledUpNode, RootCause } from '../trace/rollup';
import type { NodeStatus as ModelStatus } from '../trace/status';
import type { K8sObject } from '../trace/types';

/**
 * The diagnosis engine: it turns the rolled-up trace of one node into the
 * structured explanations shown to the user.
 *
 * A rule is a pure function of a `RolledUpNode` and a `DiagnosisContext`; it
 * returns the `Diagnosis` objects it can assert about the node, and nothing
 * when it has nothing to say. `diagnose` runs the rules in the order they are
 * registered and concatenates their findings.
 *
 * Pure: nothing is mutated, no React or Headlamp code is involved, and time
 * comes in through `DiagnosisContext.now`.
 */

/** How serious a diagnosis is. */
export type DiagnosisSeverity = 'error' | 'warn' | 'info';

/** One structured explanation of why a node is not Ready. */
export interface Diagnosis {
  /** A stable identifier for the rule's finding, such as `RootCause`, for tests and for the UI to group by. */
  code: string;
  severity: DiagnosisSeverity;
  /** A short headline, such as `Not Ready.` */
  title: string;
  /** One or more sentences that explain the finding. */
  detail: string;
  /** The facts the finding rests on: the status, the reason, the message, the path in the trace. */
  evidence: string[];
}

/**
 * What a rule may know about the cluster around the node it is given.
 *
 * `now` is the current time in milliseconds since the epoch, from an injected
 * clock, and `stuckThresholdMs` how long a node may stay not failing and not
 * Ready before it is `Stuck`. `relatedObjects` are cluster objects that are
 * not part of the trace tree, such as the provider configs or composition
 * revisions the node refers to.
 */
export interface DiagnosisContext {
  now?: number;
  stuckThresholdMs?: number;
  relatedObjects?: readonly K8sObject[];
}

/** Diagnoses one node, with the context around it. Returns nothing when the rule does not apply. */
export type Rule = (node: RolledUpNode, ctx: DiagnosisContext) => Diagnosis[];

/**
 * The severity of a diagnosis about a node in the nine-state `status`.
 *
 * `Failing`, `Missing`, `Forbidden` and `Stuck` need the user to act, so they
 * are errors. `Deleting` and `Unknown` are warnings: they explain a state the
 * user may be waiting for or cannot see. `Paused`, `Progressing` and `Ready`
 * are information.
 */
export function severityOf(status: ModelStatus): DiagnosisSeverity {
  switch (status) {
    case 'Failing':
    case 'Missing':
    case 'Forbidden':
    case 'Stuck':
      return 'error';
    case 'Deleting':
    case 'Unknown':
      return 'warn';
    default:
      return 'info';
  }
}

/**
 * Diagnoses `node` with `rules`, in the order they are registered: the
 * findings of the first rule come first, in the order the rule returned them,
 * then those of the second rule, and so on.
 *
 * Each rule gets its own copy of `ctx`, with `relatedObjects` copied as an
 * array too, so a rule cannot change what the caller or the rules after it
 * see (the objects themselves are shared and readonly by type). Every finding
 * is copied, with its `evidence` array, so a caller cannot change what a rule
 * reuses between calls. Neither `node`, `rules` nor `ctx` is mutated.
 */
export function diagnose(node: RolledUpNode, rules: readonly Rule[], ctx: DiagnosisContext = {}): Diagnosis[] {
  return rules.flatMap((rule) => rule(node, copyContext(ctx)).map(copyDiagnosis));
}

/** A context a rule cannot use to reach the caller's or another rule's: its own object, and its own `relatedObjects` array. */
function copyContext(ctx: DiagnosisContext): DiagnosisContext {
  return { ...ctx, ...(ctx.relatedObjects === undefined ? {} : { relatedObjects: [...ctx.relatedObjects] }) };
}

/** A finding with its own `evidence` array. */
function copyDiagnosis(diagnosis: Diagnosis): Diagnosis {
  return { ...diagnosis, evidence: [...diagnosis.evidence] };
}

/**
 * The baseline rule: it turns the root cause that `rollup` computed into the
 * structured counterpart of the sentence the trace view shows.
 *
 * - A node with a `rootCause` (itself or something below it is `Failing`,
 *   `Stuck`, `Missing`, `Forbidden` or `Deleting`) gets one `RootCause`
 *   diagnosis about that deepest resource.
 * - A node that is not Ready while nothing below it needs attention gets one
 *   diagnosis naming its own state: `StatusUnknown`, `ReconciliationPaused`
 *   or `StillReconciling`.
 * - A Ready node gets nothing.
 */
export const baselineRootCauseRule: Rule = (node) => {
  if (node.rootCause) {
    return [rootCauseDiagnosis(node.rootCause)];
  }

  const composite = `${node.kind}/${node.name}`;
  switch (node.nodeStatus) {
    case 'Ready':
      return [];
    case 'Unknown':
      return [
        {
          code: 'StatusUnknown',
          severity: severityOf('Unknown'),
          title: 'Status unknown.',
          detail: `${composite} has no Ready condition yet, and nothing below it is failing, missing, not readable or being deleted.`,
          evidence: ownEvidence(node),
        },
      ];
    case 'Paused':
      return [
        {
          code: 'ReconciliationPaused',
          severity: severityOf('Paused'),
          title: 'Not Ready yet.',
          detail: `Reconciliation of ${composite} is paused, so nothing changes until it is resumed.`,
          evidence: ownEvidence(node),
        },
      ];
    default:
      return [
        {
          code: 'StillReconciling',
          severity: severityOf('Progressing'),
          title: 'Not Ready yet.',
          detail: `${composite} is still being reconciled, and nothing below it is failing, missing, not readable or being deleted.`,
          evidence: ownEvidence(node),
        },
      ];
  }
};

/** The rules every caller starts from; later slices add the v0.3 rule families before or after the baseline. */
export const DEFAULT_RULES: readonly Rule[] = [baselineRootCauseRule];

/** The `RootCause` diagnosis of the deepest node that is not ready below or at a node. */
function rootCauseDiagnosis(cause: RootCause): Diagnosis {
  const namespace = cause.namespace === '' ? '(cluster-scoped)' : `in namespace ${cause.namespace}`;
  return {
    code: 'RootCause',
    severity: severityOf(cause.nodeStatus),
    title: 'Not Ready.',
    detail: `The deepest resource that is not ready is ${cause.kind}/${cause.name} ${namespace}.`,
    evidence: [
      `Status: ${cause.nodeStatus}`,
      ...ownEvidence(cause),
      // Node ids from the root's down to the cause: `apiVersion/kind/namespace/name` each.
      `Path: ${cause.path.join(' > ')}`,
    ],
  };
}

/** The reason and the message that decided a status, when they are known. */
function ownEvidence(node: Pick<RootCause, 'reason' | 'message'>): string[] {
  return [
    ...(node.reason === undefined ? [] : [`Reason: ${node.reason}`]),
    ...(node.message === undefined ? [] : [`Message: ${node.message}`]),
  ];
}
