import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildTrace } from '../trace/build';
import { rollup, type RolledUpNode } from '../trace/rollup';
import type { K8sEvent, K8sObject } from '../trace/types';
import { diagnose, type DiagnosisContext, type Rule } from './index';
import { PIPELINE_RULES, functionUnhealthyRule, invalidRevisionRule, pipelineFatalRule, pinnedOldRevisionRule, revisionGoneRule } from './pipeline';

const FIXTURE_DIR = join(import.meta.dirname, '../../fixtures/');
const SOURCE = join(import.meta.dirname, 'pipeline.ts');

interface Fixture {
  description: string;
  objects: K8sObject[];
  events: K8sEvent[];
}

const fixture: Fixture = JSON.parse(readFileSync(join(FIXTURE_DIR, 'diagnose-pipeline.json'), 'utf8'));

/** The composite of the fixture: `App/demo-app`, pinned to the invalid `CompositionRevision` `app-9f8b7`. */
const SELECTED = 'app-9f8b7';
const NEWEST = 'app-3c1d2';
const FUNCTION = 'function-patch-and-transform';

/** The object of the fixture with a kind and a name. */
function objectNamed(kind: string, name?: string): K8sObject {
  const object = fixture.objects.find((candidate) => candidate.kind === kind && (name === undefined || candidate.metadata.name === name));
  if (!object) {
    throw new Error(`fixtures/diagnose-pipeline.json has no ${kind} ${name ?? ''}`);
  }
  return object;
}

/** The composite of the fixture: `App/demo-app`, pinned to the invalid `CompositionRevision` `app-9f8b7`. */
const COMPOSITE = objectNamed('App');

/** The fixture's objects with the objects replaced by their kind and name, or added when they are new. */
function objectsWith(...replacements: K8sObject[]): K8sObject[] {
  const objects = [...fixture.objects];
  for (const replacement of replacements) {
    const index = objects.findIndex((object) => object.kind === replacement.kind && object.metadata.name === replacement.metadata.name);
    if (index === -1) {
      objects.push(replacement);
    } else {
      objects[index] = replacement;
    }
  }
  return objects;
}

/** Some objects without the objects with these names. */
function withoutFrom(objects: readonly K8sObject[], ...names: string[]): K8sObject[] {
  return objects.filter((object) => !names.includes(object.metadata.name));
}

/** The fixture's objects without the objects with these names. */
function without(...names: string[]): K8sObject[] {
  return withoutFrom(fixture.objects, ...names);
}

/** The composite with another `Synced` condition message. */
function withSyncedMessage(message: string): K8sObject {
  return { ...COMPOSITE, status: { conditions: [{ type: 'Synced', status: 'False', reason: 'ComposeResources', message }] } };
}

/** A `FunctionRevision` of `function-auto-ready` with the given conditions. */
function revisionOfAutoReady(
  ...conditions: { type: string; status: 'True' | 'False'; reason?: string; message?: string }[]
): K8sObject {
  const revision = objectNamed('FunctionRevision');
  return { ...revision, status: { conditions } };
}

/** Rolls up the composite with the objects and events it is diagnosed with, as the trace view does. */
function nodeOf(composite: K8sObject = COMPOSITE, events: K8sEvent[] = fixture.events): RolledUpNode {
  return rollup(buildTrace(composite, fixture.objects, events)).root;
}

/** A context with these related objects. */
function ctx(objects: readonly K8sObject[]): DiagnosisContext {
  return { relatedObjects: objects };
}

/** The codes a rule finds on the fixture's composite, given these related objects. */
function codes(rule: Rule, objects: readonly K8sObject[] = fixture.objects, node = nodeOf()): string[] {
  return rule(node, ctx(objects)).map((diagnosis) => diagnosis.code);
}

describe('pipeline rules', () => {
  const node = nodeOf();

  it('diagnose the fixture composite with four findings, errors first', () => {
    expect(diagnose(node, PIPELINE_RULES, ctx(fixture.objects)).map((diagnosis) => diagnosis.code)).toEqual([
      'PipelineFatal',
      'InvalidRevision',
      'FunctionUnhealthy',
      'PinnedOldRevision',
    ]);
  });

  describe('pipelineFatalRule', () => {
    it('names the step and the message of the fatal result, once for the condition and the event that both report it', () => {
      expect(pipelineFatalRule(node, ctx(fixture.objects))).toEqual([
        {
          code: 'PipelineFatal',
          severity: 'error',
          title: 'A pipeline step failed.',
          detail: 'Pipeline step "patch-resources" returned a fatal result while App/demo-app was composed: cannot patch "bucket"',
          evidence: [
            'Step: patch-resources',
            'Synced condition: composeResources: pipeline step "patch-resources" returned a fatal result: cannot patch "bucket"',
            'Warning event ComposeResources: pipeline step "patch-resources" returned a fatal result: cannot patch "bucket"',
          ],
        },
      ]);
    });

    it('matches the wording case-insensitively, with single quotes, and without a detail', () => {
      const composite = withSyncedMessage('Pipeline Step \'patch-resources\' Returned A Fatal Result.');
      const objects = objectsWith(composite);

      expect(codes(pipelineFatalRule, objects, nodeOf(composite, []))).toEqual(['PipelineFatal']);
      expect(pipelineFatalRule(nodeOf(composite, []), ctx(objects))[0]?.detail).toBe(
        'Pipeline step "patch-resources" returned a fatal result while App/demo-app was composed.',
      );
    });

    it('reports two steps of one message as two findings, and a step of an event alone', () => {
      const composite = withSyncedMessage('pipeline step "patch-resources" returned a fatal result: nope');
      const event: K8sEvent = {
        ...fixture.events[0],
        message: 'pipeline step "ready" returned a fatal result: not now',
      };

      expect(pipelineFatalRule(nodeOf(composite, [event]), ctx(objectsWith(composite))).map((diagnosis) => diagnosis.evidence[0])).toEqual([
        'Step: patch-resources',
        'Step: ready',
      ]);
    });

    it('reads the message the trace rolled up when the composite object is not a related object', () => {
      expect(pipelineFatalRule(nodeOf(COMPOSITE, []), {})).toEqual([
        {
          code: 'PipelineFatal',
          severity: 'error',
          title: 'A pipeline step failed.',
          detail: 'Pipeline step "patch-resources" returned a fatal result while App/demo-app was composed: cannot patch "bucket"',
          evidence: [
            'Step: patch-resources',
            'Synced condition: composeResources: pipeline step "patch-resources" returned a fatal result: cannot patch "bucket"',
          ],
        },
      ]);
    });

    it('finds nothing without a fatal result, or when only a Normal event mentions one', () => {
      const composite = withSyncedMessage('cannot compose resources');
      const normal: K8sEvent = { ...fixture.events[0], type: 'Normal' };

      expect(codes(pipelineFatalRule, objectsWith(composite), nodeOf(composite, []))).toEqual([]);
      expect(codes(pipelineFatalRule, objectsWith(composite), nodeOf(composite, [normal]))).toEqual([]);
      expect(codes(pipelineFatalRule, [], rollup(buildTrace(withSyncedMessage('composeResources: step "patch-resources" returned a warning'), [])).root)).toEqual([]);
    });
  });

  describe('invalidRevisionRule', () => {
    it('names the selected revision, the reason and the message of its invalid pipeline', () => {
      expect(invalidRevisionRule(node, ctx(fixture.objects))).toEqual([
        {
          code: 'InvalidRevision',
          severity: 'error',
          title: 'Invalid composition pipeline.',
          detail: `CompositionRevision/${SELECTED} (revision 1), which App/demo-app uses, has an invalid pipeline (MissingCapabilities): Step "patch-resources" needs the RunFunction capability`,
          evidence: [`Revision: ${SELECTED} (revision 1)`, 'Condition: ValidPipeline=False', 'Reason: MissingCapabilities', 'Message: Step "patch-resources" needs the RunFunction capability'],
        },
      ]);
    });

    it('finds nothing for a valid, a missing or an unselected revision', () => {
      const valid = { ...objectNamed('CompositionRevision', SELECTED), status: { conditions: [{ type: 'ValidPipeline', status: 'True' as const }] } };
      const newest = { ...COMPOSITE, spec: { crossplane: { compositionRevisionRef: { name: NEWEST } } } };
      const unselected = { ...COMPOSITE, spec: { crossplane: { resourceRefs: [] } } };

      expect(codes(invalidRevisionRule, objectsWith(valid))).toEqual([]);
      expect(codes(invalidRevisionRule, objectsWith(newest), nodeOf(newest))).toEqual([]);
      expect(codes(invalidRevisionRule, without(SELECTED))).toEqual([]);
      expect(codes(invalidRevisionRule, objectsWith(unselected), nodeOf(unselected))).toEqual([]);
      expect(codes(invalidRevisionRule, [])).toEqual([]);
    });
  });

  describe('pinnedOldRevisionRule', () => {
    it('names the pinned revision, the newest revision and the composition', () => {
      expect(pinnedOldRevisionRule(node, ctx(fixture.objects))).toEqual([
        {
          code: 'PinnedOldRevision',
          severity: 'info',
          title: 'Pinned to an older composition revision.',
          detail: `App/demo-app pins CompositionRevision/${SELECTED} (revision 1) with compositionUpdatePolicy Manual, but composition "app" has a newer revision, CompositionRevision/${NEWEST} (revision 2).`,
          evidence: ['Update policy: Manual', `Pinned revision: ${SELECTED} (revision 1)`, `Newest revision: ${NEWEST} (revision 2)`, 'Composition: app'],
        },
      ]);
    });

    it('finds nothing with the Automatic policy, without a newer revision, or for a revision of another composition', () => {
      const automatic = { ...COMPOSITE, spec: { crossplane: { compositionRevisionRef: { name: SELECTED }, compositionUpdatePolicy: 'Automatic' } } };
      const newest = { ...COMPOSITE, spec: { crossplane: { compositionRevisionRef: { name: NEWEST }, compositionUpdatePolicy: 'Manual' } } };
      const otherComposition = {
        ...objectNamed('CompositionRevision', NEWEST),
        metadata: { name: NEWEST, labels: { 'crossplane.io/composition-name': 'other' } },
      };

      expect(codes(pinnedOldRevisionRule, objectsWith(automatic), nodeOf(automatic))).toEqual([]);
      expect(codes(pinnedOldRevisionRule, objectsWith(newest), nodeOf(newest))).toEqual([]);
      expect(codes(pinnedOldRevisionRule, objectsWith(otherComposition))).toEqual([]);
      expect(codes(pinnedOldRevisionRule, without(NEWEST))).toEqual([]);
    });
  });

  describe('revisionGoneRule', () => {
    it('names the referenced revision and the other revisions that were read', () => {
      expect(revisionGoneRule(node, ctx(without(SELECTED)))).toEqual([
        {
          code: 'RevisionGone',
          severity: 'error',
          title: 'Composition revision not found.',
          detail: `CompositionRevision/${SELECTED}, which App/demo-app selects with spec.crossplane.compositionRevisionRef, was not found; it was probably deleted, or garbage-collected with the composition's revision history.`,
          evidence: [`Referenced revision: ${SELECTED}`, `Other revisions present: ${NEWEST}`],
        },
      ]);
    });

    it('also fires on the Synced message or the event that says the revision was not found', () => {
      const message = `cannot get composition revision: compositionrevisions.apiextensions.crossplane.io "${SELECTED}" not found`;
      const composite = withSyncedMessage(message);
      const event: K8sEvent = { ...fixture.events[0], message };

      expect(revisionGoneRule(nodeOf(composite, []), ctx(withoutFrom(objectsWith(composite), SELECTED, NEWEST)))[0]?.evidence).toEqual([
        `Referenced revision: ${SELECTED}`,
        `Synced condition: ${message}`,
      ]);
      expect(revisionGoneRule(node, ctx(without(SELECTED, NEWEST)))).toEqual([]);
      expect(codes(revisionGoneRule, without(SELECTED, NEWEST), nodeOf(COMPOSITE, [event]))).toEqual(['RevisionGone']);
    });

    it('finds nothing while the referenced revision is present, or without a reference', () => {
      const unselected = { ...COMPOSITE, spec: { crossplane: { resourceRefs: [] } } };

      expect(codes(revisionGoneRule)).toEqual([]);
      expect(codes(revisionGoneRule, withoutFrom(objectsWith(unselected), SELECTED), nodeOf(unselected))).toEqual([]);
      expect(codes(revisionGoneRule, [])).toEqual([]);
    });
  });

  describe('functionUnhealthyRule', () => {
    it('names the step, the function and the condition that is not healthy', () => {
      expect(functionUnhealthyRule(node, ctx(fixture.objects))).toEqual([
        {
          code: 'FunctionUnhealthy',
          severity: 'error',
          title: 'Composition function is not healthy.',
          detail: `Function/${FUNCTION}, used by pipeline step "patch-resources" of CompositionRevision/${SELECTED} for App/demo-app, is not healthy: RuntimeHealthy=False (HealthCheckFailed): connection refused.`,
          evidence: [`Step: patch-resources`, `Function: Function/${FUNCTION}`, 'Condition: RuntimeHealthy=False', 'Reason: HealthCheckFailed', 'Message: connection refused'],
        },
      ]);
    });

    it('raises no error for a FunctionRevision that is RuntimeActive=False with reason AwaitingActivation', () => {
      const awaiting = revisionOfAutoReady({ type: 'RuntimeActive', status: 'False', reason: 'AwaitingActivation' });
      const objects = objectsWith(awaiting);

      expect(awaiting.status?.conditions).toEqual([{ type: 'RuntimeActive', status: 'False', reason: 'AwaitingActivation' }]);
      expect(codes(functionUnhealthyRule, objects)).toEqual(['FunctionUnhealthy']);
      expect(functionUnhealthyRule(node, ctx(objects)).map((diagnosis) => diagnosis.evidence[1])).toEqual([`Function: Function/${FUNCTION}`]);
      expect(diagnose(node, PIPELINE_RULES, ctx(without(FUNCTION))).some((diagnosis) => diagnosis.code === 'FunctionUnhealthy')).toBe(false);
    });

    it('raises no error for a healthy or an awaiting function, or for one that was not passed', () => {
      const healthy = revisionOfAutoReady({ type: 'RuntimeHealthy', status: 'True' });
      const healthyWhileAwaiting = revisionOfAutoReady(
        { type: 'Healthy', status: 'True', reason: 'AwaitingActivation' },
        { type: 'RuntimeActive', status: 'False', reason: 'AwaitingActivation' },
      );

      expect(codes(functionUnhealthyRule, objectsWith(healthy))).toEqual(['FunctionUnhealthy']);
      expect(codes(functionUnhealthyRule, objectsWith(healthyWhileAwaiting))).toEqual(['FunctionUnhealthy']);
      expect(codes(functionUnhealthyRule, without(FUNCTION))).toEqual([]);
      expect(codes(functionUnhealthyRule, without('auto-ready-7d4a'))).toEqual(['FunctionUnhealthy']);
    });

    it('reports a FunctionRevision with a false or unknown runtime health, and a function without conditions', () => {
      const unknown = revisionOfAutoReady({ type: 'RuntimeHealthy', status: 'False', reason: 'HealthCheckFailed', message: 'timeout' });
      const noConditions = { ...objectNamed('Function', FUNCTION), status: undefined };
      const found = (object: K8sObject) => functionUnhealthyRule(node, ctx(objectsWith(object))).map((diagnosis) => diagnosis.detail);

      // In the order of the pipeline: the step "patch-resources" comes before "ready".
      expect(found(unknown)).toEqual([
        `Function/${FUNCTION}, used by pipeline step "patch-resources" of CompositionRevision/${SELECTED} for App/demo-app, is not healthy: RuntimeHealthy=False (HealthCheckFailed): connection refused.`,
        `FunctionRevision/auto-ready-7d4a, used by pipeline step "ready" of CompositionRevision/${SELECTED} for App/demo-app, is not healthy: RuntimeHealthy=False (HealthCheckFailed): timeout.`,
      ]);
      expect(found(noConditions)[0]).toBe(
        `Function/${FUNCTION}, used by pipeline step "patch-resources" of CompositionRevision/${SELECTED} for App/demo-app, is not healthy: it reports no Healthy or RuntimeHealthy condition.`,
      );
    });

    it('names every step that uses the function once', () => {
      const revision = {
        ...objectNamed('CompositionRevision', SELECTED),
        spec: {
          revision: 1,
          pipeline: [
            { step: 'patch-resources', functionRef: { name: FUNCTION } },
            { step: 'patch-again', functionRef: { name: FUNCTION } },
          ],
        },
      };
      const [diagnosis, ...rest] = functionUnhealthyRule(node, ctx(objectsWith(revision)));

      expect(rest).toEqual([]);
      expect(diagnosis?.detail).toBe(
        `Function/${FUNCTION}, used by pipeline steps "patch-resources", "patch-again" of CompositionRevision/${SELECTED} for App/demo-app, is not healthy: RuntimeHealthy=False (HealthCheckFailed): connection refused.`,
      );
      expect(diagnosis?.evidence.slice(0, 2)).toEqual(['Step: patch-resources', 'Step: patch-again']);
    });

    it('finds nothing without a selected revision', () => {
      expect(codes(functionUnhealthyRule, without(SELECTED))).toEqual([]);
    });
  });

  describe('purity', () => {
    it('imports no React and no Headlamp module', () => {
      expect(readFileSync(SOURCE, 'utf8')).not.toMatch(/from\s+['"](react|react-dom|@kinvolk\/headlamp-plugin|@headlamp-k8s|@mui)/);
    });

    it.each<[string, Rule]>([
      ['pipelineFatalRule', pipelineFatalRule],
      ['invalidRevisionRule', invalidRevisionRule],
      ['pinnedOldRevisionRule', pinnedOldRevisionRule],
      ['revisionGoneRule', revisionGoneRule],
      ['functionUnhealthyRule', functionUnhealthyRule],
    ])('%s does not mutate the node or the context', (_name, rule) => {
      const context = ctx(fixture.objects);
      const before = JSON.stringify({ node, context });

      rule(node, context);

      expect(JSON.stringify({ node, context })).toBe(before);
    });

    it('finds nothing on a node that is not the composite', () => {
      const deployment: K8sObject = {
        apiVersion: 'apps/v1',
        kind: 'Deployment',
        metadata: { name: 'demo-app', namespace: 'demo' },
        status: { conditions: [{ type: 'Ready', status: 'False', reason: 'Progressing', message: 'ReplicaSet is progressing' }] },
      };
      const child = rollup(buildTrace(deployment, [deployment], [])).root;

      expect(diagnose(child, PIPELINE_RULES, ctx(fixture.objects))).toEqual([]);
    });
  });
});
