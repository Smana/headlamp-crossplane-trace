import type { RolledUpNode } from '../trace/rollup';
import type { K8sCondition, K8sEvent, K8sObject } from '../trace/types';
import type { DiagnosisContext, Rule } from './index';

/**
 * The pipeline and composition revision rules of Crossplane v2: they explain
 * why a composite is not Ready when the cause is in its composition, not in
 * a composed resource.
 *
 * The rules read the raw cluster objects the caller passes in
 * `ctx.relatedObjects`: the composite itself (the node the rule is given),
 * the `CompositionRevision` objects of its composition, and the `Function`
 * and `FunctionRevision` objects its pipeline steps use. A rule that cannot
 * find the object it needs returns nothing; it never guesses.
 *
 * Pure: nothing is mutated, no React or Headlamp code is involved, and no
 * clock is read.
 */

/** Label of a `CompositionRevision` naming the `Composition` it belongs to. */
const COMPOSITION_NAME_LABEL = 'crossplane.io/composition-name';
/** Label of a `FunctionRevision` naming the `Function` it is a revision of. */
const FUNCTION_LABEL = 'pkg.crossplane.io/function';
/** Condition types whose `True` means a function's runtime is healthy. */
const HEALTHY_CONDITION_TYPES: readonly string[] = ['Healthy', 'RuntimeHealthy'];
/** A reason that means a function revision exists but has not been started yet; that is not a failure. */
const AWAITING_ACTIVATION = 'AwaitingActivation';

/** The message Crossplane reports when a pipeline step returns a fatal result: `pipeline step "<step>" returned a fatal result[: <detail>]`. */
const FATAL_STEP = /pipeline step\s+(["'`])(?<step>[^"'`]+)\1\s+returned a fatal result(?::\s*(?<detail>.+?))?\.?\s*$/gim;
/** A message saying the composition revision of a composite does not exist. */
const REVISION_NOT_FOUND = /composition\s*revisions?\b[\s\S]*\b(?:not found|404)\b/i;

/** A message the rules read, with where it was read from. */
interface TextSource {
  /** `Synced condition` or `Warning event ComposeResources`, for the evidence. */
  source: string;
  text: string;
}

/** The `CompositionRevision` a composite selects with `spec.crossplane.compositionRevisionRef.name`. */
interface SelectedRevision {
  object: K8sObject;
  name: string;
  /** `spec.revision`, when the object has one. */
  revision?: number;
}

/** A pipeline step of a `CompositionRevision` and the `Function` it uses. */
interface PipelineStep {
  step: string;
  function: string;
}

/** Whether a `Function` or `FunctionRevision` can run a pipeline step. */
type FunctionHealth = { verdict: 'healthy' | 'neutral' } | { verdict: 'unhealthy'; condition?: K8sCondition };

/**
 * Reports every pipeline step that returned a fatal result while the
 * composite was composed.
 *
 * The step is read from the `Synced` condition message of the composite and
 * from its Warning events, such as the `ComposeResources` one, whichever
 * wording the case uses. A step reported by both is one finding.
 */
export const pipelineFatalRule: Rule = (node, ctx) => {
  const composite = `${node.kind}/${node.name}`;
  const sources = syncedFailureSources(node, ctx);
  const findings = new Map<string, { step: string; detail?: string; sources: TextSource[] }>();

  for (const source of sources) {
    for (const match of source.text.matchAll(FATAL_STEP)) {
      const step = match.groups?.step;
      if (step === undefined) {
        continue;
      }
      const detail = trimSentence(match.groups?.detail ?? '');
      const key = JSON.stringify([step, detail]);
      const finding = findings.get(key) ?? { step, detail, sources: [] };
      finding.sources.push(source);
      findings.set(key, finding);
    }
  }

  return [...findings.values()].map((finding) => ({
    code: 'PipelineFatal',
    severity: 'error',
    title: 'A pipeline step failed.',
    detail: `Pipeline step "${finding.step}" returned a fatal result while ${composite} was composed${finding.detail ? `: ${finding.detail}` : '.'}`,
    evidence: [`Step: ${finding.step}`, ...finding.sources.map((source) => `${source.source}: ${source.text}`)],
  }));
};

/**
 * Reports the selected `CompositionRevision` of the composite when its
 * pipeline is not valid (`ValidPipeline=False`), with the reason, such as
 * `MissingCapabilities` or `InvalidPipeline`, and the message.
 */
export const invalidRevisionRule: Rule = (node, ctx) => {
  const selected = selectedRevision(node, ctx);
  const valid = selected ? conditionOf(selected.object, 'ValidPipeline') : undefined;
  if (!selected || valid?.status !== 'False') {
    return [];
  }

  const revision = revisionLabel(selected);
  return [
    {
      code: 'InvalidRevision',
      severity: 'error',
      title: 'Invalid composition pipeline.',
      detail: `CompositionRevision/${revision}, which ${node.kind}/${node.name} uses, has an invalid pipeline${valid.reason ? ` (${valid.reason})` : ''}${valid.message ? `: ${valid.message}` : '.'}`,
      evidence: [
        `Revision: ${revision}`,
        'Condition: ValidPipeline=False',
        ...(valid.reason === undefined ? [] : [`Reason: ${valid.reason}`]),
        ...(valid.message === undefined ? [] : [`Message: ${valid.message}`]),
      ],
    },
  ];
};

/**
 * Reports a composite that pins an older `CompositionRevision` with
 * `spec.crossplane.compositionUpdatePolicy: Manual` while the composition
 * has a newer revision. Information, not an error: the pin is the user's
 * choice, and the finding tells them a newer revision exists.
 */
export const pinnedOldRevisionRule: Rule = (node, ctx) => {
  const composite = compositeOf(node, ctx);
  const selected = selectedRevision(node, ctx);
  if (!composite || !selected || selected.revision === undefined || compositionUpdatePolicy(composite) !== 'Manual') {
    return [];
  }

  const composition = labelOf(selected.object, COMPOSITION_NAME_LABEL);
  if (composition === undefined) {
    return [];
  }

  let newest: K8sObject | undefined;
  for (const revision of compositionRevisions(ctx)) {
    if (
      revision.metadata.name !== selected.name &&
      labelOf(revision, COMPOSITION_NAME_LABEL) === composition &&
      (revisionNumberOf(revision) ?? 0) > selected.revision &&
      (!newest || (revisionNumberOf(revision) ?? 0) > (revisionNumberOf(newest) ?? 0))
    ) {
      newest = revision;
    }
  }
  if (!newest) {
    return [];
  }

  const pinnedRevision = revisionLabel(selected);
  const newestRevision = revisionLabel({ object: newest, name: newest.metadata.name, revision: revisionNumberOf(newest) });
  return [
    {
      code: 'PinnedOldRevision',
      severity: 'info',
      title: 'Pinned to an older composition revision.',
      detail: `${node.kind}/${node.name} pins CompositionRevision/${pinnedRevision} with compositionUpdatePolicy Manual, but composition "${composition}" has a newer revision, CompositionRevision/${newestRevision}.`,
      evidence: [
        'Update policy: Manual',
        `Pinned revision: ${pinnedRevision}`,
        `Newest revision: ${newestRevision}`,
        `Composition: ${composition}`,
      ],
    },
  ];
};

/**
 * Reports a composite whose `spec.crossplane.compositionRevisionRef` names a
 * `CompositionRevision` that is not among the related objects. It fires only
 * when something shows the revisions were read: another revision of the
 * composition is present, or the `Synced=False` message or an event says the
 * revision was not found.
 */
export const revisionGoneRule: Rule = (node, ctx) => {
  const composite = compositeOf(node, ctx);
  const referenced = composite ? compositionRevisionRefName(composite) : undefined;
  if (!composite || referenced === undefined) {
    return [];
  }

  const revisions = compositionRevisions(ctx);
  if (revisions.some((revision) => revision.metadata.name === referenced)) {
    return [];
  }

  const others = revisions.filter((revision) => revision.metadata.name !== referenced);
  const notFound = syncedFailureSources(node, ctx).filter((source) => REVISION_NOT_FOUND.test(source.text));
  if (others.length === 0 && notFound.length === 0) {
    return [];
  }

  return [
    {
      code: 'RevisionGone',
      severity: 'error',
      title: 'Composition revision not found.',
      detail: `CompositionRevision/${referenced}, which ${node.kind}/${node.name} selects with spec.crossplane.compositionRevisionRef, was not found; it was probably deleted, or garbage-collected with the composition's revision history.`,
      evidence: [
        `Referenced revision: ${referenced}`,
        ...(others.length === 0 ? [] : [`Other revisions present: ${others.map((revision) => revision.metadata.name).join(', ')}`]),
        ...notFound.map((source) => `${source.source}: ${source.text}`),
      ],
    },
  ];
};

/**
 * Reports the `Function` or `FunctionRevision` objects of the selected
 * revision's pipeline that are present among the related objects and are
 * not healthy: `Healthy` or `RuntimeHealthy` is not `True`, or the object
 * reports neither.
 *
 * A revision that is `RuntimeActive=False` with reason `AwaitingActivation`
 * is neutral: it has not been started yet, which is not a failure, so it
 * raises no finding even while it reports no healthy condition.
 */
export const functionUnhealthyRule: Rule = (node, ctx) => {
  const selected = selectedRevision(node, ctx);
  if (!selected) {
    return [];
  }

  const unhealthy = new Map<K8sObject, string[]>();
  for (const { step, function: functionName } of pipelineSteps(selected.object)) {
    for (const object of functionObjects(functionName, ctx)) {
      if (functionHealth(object).verdict === 'unhealthy') {
        const steps = unhealthy.get(object) ?? [];
        steps.push(step);
        unhealthy.set(object, steps);
      }
    }
  }

  return [...unhealthy.entries()].map(([object, steps]) => {
    const health = functionHealth(object);
    const condition = health.verdict === 'unhealthy' ? health.condition : undefined;
    const why = condition
      ? `${condition.type}=${condition.status}${condition.reason ? ` (${condition.reason})` : ''}${condition.message ? `: ${condition.message}` : ''}`
      : 'it reports no Healthy or RuntimeHealthy condition';
    return {
      code: 'FunctionUnhealthy',
      severity: 'error',
      title: 'Composition function is not healthy.',
      detail: `${object.kind}/${object.metadata.name}, used by pipeline ${steps.length === 1 ? 'step' : 'steps'} ${steps.map((step) => `"${step}"`).join(', ')} of CompositionRevision/${selected.name} for ${node.kind}/${node.name}, is not healthy: ${why}.`,
      evidence: [
        ...steps.map((step) => `Step: ${step}`),
        `Function: ${object.kind}/${object.metadata.name}`,
        ...(condition === undefined
          ? []
          : [`Condition: ${condition.type}=${condition.status}`, ...(condition.reason === undefined ? [] : [`Reason: ${condition.reason}`]), ...(condition.message === undefined ? [] : [`Message: ${condition.message}`])]),
      ],
    };
  });
};

/** The pipeline and revision rules, errors first and the pinning information last. */
export const PIPELINE_RULES: readonly Rule[] = [pipelineFatalRule, invalidRevisionRule, revisionGoneRule, functionUnhealthyRule, pinnedOldRevisionRule];

/** Whether a value is a plain object the rules can read a field of. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The namespace of an object, or an empty string when it is cluster-scoped. */
function namespaceOf(object: K8sObject): string {
  return object.metadata.namespace ?? '';
}

/** The raw object of the node among the related objects, when the caller passed it. */
function compositeOf(node: RolledUpNode, ctx: DiagnosisContext): K8sObject | undefined {
  return ctx.relatedObjects?.find(
    (object) => object.apiVersion === node.apiVersion && object.kind === node.kind && object.metadata.name === node.name && namespaceOf(object) === node.namespace,
  );
}

/** `spec.crossplane.compositionRevisionRef.name` of a composite, when it selects a revision. */
function compositionRevisionRefName(object: K8sObject): string | undefined {
  const ref = object.spec?.crossplane?.compositionRevisionRef;
  return isRecord(ref) && typeof ref.name === 'string' ? ref.name : undefined;
}

/** `spec.crossplane.compositionUpdatePolicy` of a composite, when it has one. */
function compositionUpdatePolicy(object: K8sObject): string | undefined {
  const policy = object.spec?.crossplane?.compositionUpdatePolicy;
  return typeof policy === 'string' ? policy : undefined;
}

/** The `CompositionRevision` objects among the related objects. */
function compositionRevisions(ctx: DiagnosisContext): K8sObject[] {
  return (ctx.relatedObjects ?? []).filter((object) => object.kind === 'CompositionRevision');
}

/** The revision the composite selects, when it is among the related objects. */
function selectedRevision(node: RolledUpNode, ctx: DiagnosisContext): SelectedRevision | undefined {
  const composite = compositeOf(node, ctx);
  const name = composite ? compositionRevisionRefName(composite) : undefined;
  const object = name === undefined ? undefined : compositionRevisions(ctx).find((revision) => revision.metadata.name === name);
  return name !== undefined && object ? { object, name, revision: revisionNumberOf(object) } : undefined;
}

/** `spec.revision` of a `CompositionRevision`, when it has one. */
function revisionNumberOf(object: K8sObject): number | undefined {
  const revision = object.spec?.revision;
  return typeof revision === 'number' ? revision : undefined;
}

/** `name (revision N)`, or just the name of a revision without a number. */
function revisionLabel(revision: SelectedRevision): string {
  return revision.revision === undefined ? revision.name : `${revision.name} (revision ${revision.revision})`;
}

/** The value of a label, when it is a string. */
function labelOf(object: K8sObject, label: string): string | undefined {
  const value = object.metadata.labels?.[label];
  return typeof value === 'string' ? value : undefined;
}

/** The conditions of an object, or an empty array. */
function conditionsOf(object: K8sObject): K8sCondition[] {
  return object.status?.conditions ?? [];
}

/** The condition of an object with a type, when it has one. */
function conditionOf(object: K8sObject, type: string): K8sCondition | undefined {
  return conditionsOf(object).find((condition) => condition.type === type);
}

/** The steps of a `CompositionRevision`'s `spec.pipeline` with the `Function` each uses. */
function pipelineSteps(revision: K8sObject): PipelineStep[] {
  const pipeline = revision.spec?.pipeline;
  if (!Array.isArray(pipeline)) {
    return [];
  }
  return pipeline.flatMap((entry, index) => {
    if (!isRecord(entry)) {
      return [];
    }
    const reference = entry.functionRef;
    if (!isRecord(reference) || typeof reference.name !== 'string' || (reference.kind !== undefined && reference.kind !== 'Function')) {
      return [];
    }
    return [{ step: typeof entry.step === 'string' ? entry.step : `#${index + 1}`, function: reference.name }];
  });
}

/** The `Function` with a name and the `FunctionRevision` objects of that function, among the related objects. */
function functionObjects(functionName: string, ctx: DiagnosisContext): K8sObject[] {
  return (ctx.relatedObjects ?? []).filter((object) =>
    object.kind === 'Function' ? object.metadata.name === functionName : object.kind === 'FunctionRevision' && labelOf(object, FUNCTION_LABEL) === functionName,
  );
}

/**
 * Whether a `Function` or `FunctionRevision` is healthy: it is healthy when
 * `Healthy` or `RuntimeHealthy` is `True`, neutral when it reports
 * `AwaitingActivation` on a `False` condition, and unhealthy otherwise.
 */
function functionHealth(object: K8sObject): FunctionHealth {
  const conditions = conditionsOf(object);
  if (conditions.some((condition) => HEALTHY_CONDITION_TYPES.includes(condition.type) && condition.status === 'True')) {
    return { verdict: 'healthy' };
  }
  if (conditions.some((condition) => condition.status === 'False' && condition.reason === AWAITING_ACTIVATION)) {
    return { verdict: 'neutral' };
  }
  const condition = conditions.find((condition) => HEALTHY_CONDITION_TYPES.includes(condition.type));
  return condition ? { verdict: 'unhealthy', condition } : { verdict: 'unhealthy' };
}

/**
 * The messages that say why the composite is not `Synced`: its `Synced`
 * condition message, or the reason the trace rolled up for the node when the
 * composite's object was not passed, and the messages of its Warning events.
 */
function syncedFailureSources(node: RolledUpNode, ctx: DiagnosisContext): TextSource[] {
  const composite = compositeOf(node, ctx);
  const condition = composite ? conditionOf(composite, 'Synced') : undefined;
  const events = [
    ...node.events,
    ...(ctx.relatedObjects ?? []).filter((object): object is K8sEvent => object.kind === 'Event').filter((event) => isEventAbout(event, node)),
  ].filter((event) => event.type === 'Warning' && typeof event.message === 'string');
  const unique = (sources: TextSource[]) => sources.filter((source, index) => sources.findIndex((other) => other.source === source.source && other.text === source.text) === index);

  return unique([
    ...(condition?.message === undefined ? [] : [{ source: 'Synced condition', text: condition.message }]),
    // Without the composite's object, the reason the trace rolled up is the Synced condition's message, or the event's.
    ...(composite || node.synced !== 'False' || node.message === undefined ? [] : [{ source: 'Synced condition', text: node.message }]),
    ...events.map((event) => ({ source: `Warning event ${event.reason ?? ''}`.trim(), text: event.message ?? '' })),
  ]);
}

/** Whether an `Event` is about the node. */
function isEventAbout(event: K8sEvent, node: RolledUpNode): boolean {
  const involved = event.involvedObject;
  return involved.kind === node.kind && involved.name === node.name && (involved.namespace ?? '') === node.namespace;
}

/** A message without its trailing whitespace and full stop, to end a sentence with. */
function trimSentence(text: string): string {
  return text.trim().replace(/\.+$/, '');
}
