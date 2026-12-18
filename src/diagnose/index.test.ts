import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildTrace, nodeId } from '../trace/build';
import { rollup, type RolledUpNode } from '../trace/rollup';
import type { NodeStatus as ModelStatus } from '../trace/status';
import type { K8sCondition, K8sEvent, K8sObject } from '../trace/types';
import { DEFAULT_RULES, baselineRootCauseRule, diagnose, severityOf, type Diagnosis, type DiagnosisContext, type Rule } from './index';

const FIXTURES_DIR = join(import.meta.dirname, '../../fixtures/');

interface Fixture {
  description: string;
  objects: K8sObject[];
  events: K8sEvent[];
}

function loadFixture(file: string): Fixture {
  return JSON.parse(readFileSync(join(FIXTURES_DIR, file), 'utf8')) as Fixture;
}

const ROOT_ID = nodeId('platform.example.io/v1alpha1', 'App', 'demo', 'demo-app');
const DEPLOYMENT_ID = nodeId('apps/v1', 'Deployment', 'demo', 'demo-app');
const HTTPROUTE_ID = nodeId('gateway.networking.k8s.io/v1', 'HTTPRoute', 'demo', 'demo-app');
const CLUSTER_ROOT_ID = nodeId('platform.example.io/v1alpha1', 'ClusterApp', '', 'demo-app');
const CONFIGMAP_ID = nodeId('v1', 'ConfigMap', 'demo-db', 'demo-app');

/** The injected clock: ten minutes after the composite under test started creating its resources. */
const AT = Date.parse('2026-12-10T13:15:54Z');
const NOW = AT + 600_001;

function condition(type: string, status: K8sCondition['status'], reason?: string, message?: string): K8sCondition {
  return { type, status, ...(reason === undefined ? {} : { reason }), ...(message === undefined ? {} : { message }) };
}

function object(apiVersion: string, kind: string, conditions?: K8sCondition[], extra: Partial<K8sObject> = {}): K8sObject {
  return { apiVersion, kind, metadata: { name: 'demo-app', namespace: 'demo' }, ...(conditions ? { status: { conditions } } : {}), ...extra };
}

/** A composite still being created: `Ready=False` with reason `Creating`, since `AT`. */
function creatingApp(): K8sObject {
  return object('platform.example.io/v1alpha1', 'App', [
    { type: 'Ready', status: 'False', reason: 'Creating', message: 'Creating resources', lastTransitionTime: new Date(AT).toISOString() },
  ]);
}

/** Rolls up the composite of a fixture, as the trace view does. */
function rollupFixture(file: string, unreadableIds?: ReadonlySet<string>): RolledUpNode {
  const fixture = loadFixture(file);
  const root = fixture.objects.find((candidate) => candidate.kind.endsWith('App'));
  if (!root) {
    throw new Error(`${file} has no composite resource`);
  }
  return rollup(buildTrace(root, fixture.objects, fixture.events, unreadableIds)).root;
}

function childOf(node: RolledUpNode, kind: string): RolledUpNode {
  const child = node.children.find((candidate) => candidate.kind === kind);
  if (!child) {
    throw new Error(`no ${kind} child under ${node.id}`);
  }
  return child;
}

/** A rule that returns one diagnosis per code it is given. */
function ruleOf(...codes: string[]): Rule {
  return () => codes.map((code) => ({ code, severity: 'info', title: code, detail: code, evidence: [] }));
}

describe('diagnose', () => {
  describe('rule order', () => {
    const first = ruleOf('A1', 'A2');
    const second = ruleOf('B1');
    const silent = ruleOf();

    it.each<[string, Rule[], string[]]>([
      ['runs the rules in the order they are registered', [first, second], ['A1', 'A2', 'B1']],
      ['runs the same rules in the other order just as they are given', [second, first], ['B1', 'A1', 'A2']],
      ['keeps the findings of one rule in the order the rule returned them', [first], ['A1', 'A2']],
      ['lets a rule without findings through without changing the order', [first, silent, second], ['A1', 'A2', 'B1']],
      ['returns nothing without rules', [], []],
    ])('%s', (_description, rules, expected) => {
      const node = rollupFixture('failing-managed.json');

      expect(diagnose(node, rules).map((diagnosis) => diagnosis.code)).toEqual(expected);
    });

    it('gives every rule the node and the context', () => {
      const node = rollupFixture('failing-managed.json');
      const calls: [RolledUpNode, DiagnosisContext][] = [];
      const spy: Rule = (givenNode, givenCtx) => {
        calls.push([givenNode, givenCtx]);
        return [];
      };
      const ctx: DiagnosisContext = { now: NOW, stuckThresholdMs: 60_000, relatedObjects: [object('v1', 'ConfigMap')] };

      diagnose(node, [spy, spy], ctx);

      expect(calls).toEqual([
        [node, ctx],
        [node, ctx],
      ]);
    });
  });

  describe('a healthy node', () => {
    it('gets no diagnosis from the default rules', () => {
      expect(diagnose(rollupFixture('healthy.json'), DEFAULT_RULES)).toEqual([]);
    });

    it('gets nothing for a Ready child; a kind that reports no conditions is Unknown, not Ready, to the nine-state model', () => {
      const root = rollupFixture('healthy.json');
      const byKind = Object.fromEntries(root.children.map((child) => [child.kind, diagnose(child, DEFAULT_RULES).map((diagnosis) => diagnosis.code)]));

      expect(byKind).toEqual({ Deployment: [], HTTPRoute: ['StatusUnknown'], ServiceAccount: ['StatusUnknown'], Service: ['StatusUnknown'] });
    });

    it('gets no diagnosis without a context', () => {
      expect(diagnose(rollupFixture('healthy.json'), [baselineRootCauseRule], undefined)).toEqual([]);
    });
  });

  describe('purity', () => {
    const ctx: DiagnosisContext = { now: NOW, relatedObjects: [object('v1', 'ConfigMap', undefined, { metadata: { name: 'cm', namespace: 'demo' } })] };

    it('does not mutate the node or the context', () => {
      const node = rollupFixture('failing-managed.json');
      const before = JSON.stringify({ node, ctx });

      diagnose(node, DEFAULT_RULES, ctx);

      expect(JSON.stringify({ node, ctx })).toBe(before);
    });

    it('does not reorder the rules it was given', () => {
      const node = rollupFixture('failing-managed.json');
      const first = ruleOf('B');
      const second = ruleOf('A');
      const rules: Rule[] = [first, second];

      diagnose(node, rules);

      expect(rules).toEqual([first, second]);
    });

    it('gives each rule its own copy of the context, so a rule cannot change the caller’s', () => {
      const node = rollupFixture('healthy.json');
      const meddling: Rule = (_node, given) => {
        given.now = 0;
        // A rule that ignores the `readonly` type could still add to the array; the copy must keep it from the caller.
        (given.relatedObjects as K8sObject[]).push(object('v1', 'Secret'));
        return [];
      };
      const seen: DiagnosisContext[] = [];
      const reading: Rule = (_node, given) => {
        seen.push(given);
        return [];
      };

      diagnose(node, [meddling, reading], ctx);

      expect(ctx.now).toBe(NOW);
      expect(ctx.relatedObjects).toHaveLength(1);
      expect(seen[0]?.now).toBe(NOW);
      expect(seen[0]?.relatedObjects).toHaveLength(1);
      expect(seen[0]).not.toBe(ctx);
    });

    it('copies each finding and its evidence, so a caller cannot change what a rule reuses', () => {
      const node = rollupFixture('healthy.json');
      const shared: Diagnosis = { code: 'Shared', severity: 'warn', title: 't', detail: 'd', evidence: ['e'] };
      const reusing: Rule = () => [shared];

      const [first, second] = diagnose(node, [reusing, reusing]);

      expect(first).not.toBe(shared);
      expect(first?.evidence).not.toBe(shared.evidence);
      first?.evidence.push('changed');
      expect(second?.evidence).toEqual(['e']);
      expect(shared.evidence).toEqual(['e']);
    });
  });

  describe('severityOf', () => {
    it.each<[ModelStatus, Diagnosis['severity']]>([
      ['Missing', 'error'],
      ['Forbidden', 'error'],
      ['Failing', 'error'],
      ['Stuck', 'error'],
      ['Deleting', 'warn'],
      ['Unknown', 'warn'],
      ['Paused', 'info'],
      ['Progressing', 'info'],
      ['Ready', 'info'],
    ])('maps %s to %s', (status, severity) => {
      expect(severityOf(status)).toBe(severity);
    });
  });

  describe('baselineRootCauseRule', () => {
    /** A ready composite with a `Ready=False` `Creating` condition. */
    const creating = creatingApp();

    it.each<[string, () => RolledUpNode, Diagnosis]>([
      [
        'the failing Deployment of fixtures/failing-managed.json, rolled up to the composite',
        () => rollupFixture('failing-managed.json'),
        {
          code: 'RootCause',
          severity: 'error',
          title: 'Not Ready.',
          detail: 'The deepest resource that is not ready is Deployment/demo-app in namespace demo.',
          evidence: [
            'Status: Failing',
            'Reason: Failed',
            'Message: Failed to pull image "ghcr.io/example/demo-app:v9.9.9": not found',
            `Path: ${ROOT_ID} > ${DEPLOYMENT_ID}`,
          ],
        },
      ],
      [
        'the failing Deployment itself',
        () => childOf(rollupFixture('failing-managed.json'), 'Deployment'),
        {
          code: 'RootCause',
          severity: 'error',
          title: 'Not Ready.',
          detail: 'The deepest resource that is not ready is Deployment/demo-app in namespace demo.',
          evidence: [
            'Status: Failing',
            'Reason: Failed',
            'Message: Failed to pull image "ghcr.io/example/demo-app:v9.9.9": not found',
            // The path is the one from the trace's root, whoever is diagnosed.
            `Path: ${ROOT_ID} > ${DEPLOYMENT_ID}`,
          ],
        },
      ],
      [
        'the missing HTTPRoute of fixtures/missing-ref.json',
        () => rollupFixture('missing-ref.json'),
        {
          code: 'RootCause',
          severity: 'error',
          title: 'Not Ready.',
          detail: 'The deepest resource that is not ready is HTTPRoute/demo-app in namespace demo.',
          evidence: [
            'Status: Missing',
            'Reason: NotFound',
            'Message: gateway.networking.k8s.io/v1 HTTPRoute "demo-app" in namespace "demo" was not found in the cluster.',
            `Path: ${ROOT_ID} > ${HTTPROUTE_ID}`,
          ],
        },
      ],
      [
        'a composed resource the user is not allowed to read',
        () => rollupFixture('missing-ref.json', new Set([HTTPROUTE_ID])),
        {
          code: 'RootCause',
          severity: 'error',
          title: 'Not Ready.',
          detail: 'The deepest resource that is not ready is HTTPRoute/demo-app in namespace demo.',
          evidence: [
            'Status: Forbidden',
            'Reason: Forbidden',
            'Message: gateway.networking.k8s.io/v1 HTTPRoute "demo-app" in namespace "demo" could not be read: the current user is probably not allowed to get gateway.networking.k8s.io/v1 HTTPRoute (RBAC).',
            `Path: ${ROOT_ID} > ${HTTPROUTE_ID}`,
          ],
        },
      ],
      [
        'a composite stuck on creating its resources',
        () => rollup(buildTrace(creating, []), { now: NOW }).root,
        {
          code: 'RootCause',
          severity: 'error',
          title: 'Not Ready.',
          detail: 'The deepest resource that is not ready is App/demo-app in namespace demo.',
          evidence: ['Status: Stuck', 'Reason: Creating', 'Message: Creating resources', `Path: ${nodeId('platform.example.io/v1alpha1', 'App', 'demo', 'demo-app')}`],
        },
      ],
      [
        'a composite being deleted',
        () => {
          const deleting = object('platform.example.io/v1alpha1', 'App', [condition('Ready', 'True')], {
            metadata: { name: 'demo-app', namespace: 'demo', deletionTimestamp: '2026-12-10T14:00:00Z' },
          });
          return rollup(buildTrace(deleting, [])).root;
        },
        {
          code: 'RootCause',
          severity: 'warn',
          title: 'Not Ready.',
          detail: 'The deepest resource that is not ready is App/demo-app in namespace demo.',
          evidence: [
            'Status: Deleting',
            'Reason: Deleting',
            'Message: platform.example.io/v1alpha1 App "demo-app" in namespace "demo" is being deleted.',
            `Path: ${nodeId('platform.example.io/v1alpha1', 'App', 'demo', 'demo-app')}`,
          ],
        },
      ],
      [
        'a composite with no conditions at all',
        () => rollup(buildTrace(object('platform.example.io/v1alpha1', 'App'), [])).root,
        {
          code: 'StatusUnknown',
          severity: 'warn',
          title: 'Status unknown.',
          detail: 'App/demo-app has no Ready condition yet, and nothing below it is failing, missing, not readable or being deleted.',
          evidence: [],
        },
      ],
      [
        'a paused composite',
        () => {
          const paused = object('platform.example.io/v1alpha1', 'App', undefined, {
            metadata: { name: 'demo-app', namespace: 'demo', annotations: { 'crossplane.io/paused': 'true' } },
          });
          return rollup(buildTrace(paused, [])).root;
        },
        {
          code: 'ReconciliationPaused',
          severity: 'info',
          title: 'Not Ready yet.',
          detail: 'Reconciliation of App/demo-app is paused, so nothing changes until it is resumed.',
          // The rollup gives a paused node without conditions neither a reason nor a message.
          evidence: [],
        },
      ],
      [
        'a composite still being reconciled',
        () => rollup(buildTrace(creating, []), { now: AT + 1 }).root,
        {
          code: 'StillReconciling',
          severity: 'info',
          title: 'Not Ready yet.',
          detail: 'App/demo-app is still being reconciled, and nothing below it is failing, missing, not readable or being deleted.',
          evidence: ['Reason: Creating', 'Message: Creating resources'],
        },
      ],
      [
        'the cluster-scoped composite of fixtures/cluster-xr.json, which blames a ConfigMap missing from the namespace its reference names',
        () => rollupFixture('cluster-xr.json'),
        {
          code: 'RootCause',
          severity: 'error',
          title: 'Not Ready.',
          detail: 'The deepest resource that is not ready is ConfigMap/demo-app in namespace demo-db.',
          evidence: [
            'Status: Missing',
            'Reason: NotFound',
            'Message: v1 ConfigMap "demo-app" in namespace "demo-db" was not found in the cluster.',
            `Path: ${CLUSTER_ROOT_ID} > ${CONFIGMAP_ID}`,
          ],
        },
      ],
    ])('ports the v0.2 root-cause sentence for %s', (_description, nodeOf, expected) => {
      const node = nodeOf();

      expect(diagnose(node, DEFAULT_RULES)).toEqual([expected]);
      expect(baselineRootCauseRule(node, {})).toEqual([expected]);
    });

    it('names a cluster-scoped root cause without a namespace', () => {
      const deleting = object('v1', 'Namespace', undefined, {
        metadata: { name: 'demo', deletionTimestamp: '2026-12-10T14:00:00Z' },
      });
      const { root } = rollup(buildTrace(deleting, []));

      expect(diagnose(root, DEFAULT_RULES)).toEqual([
        {
          code: 'RootCause',
          severity: 'warn',
          title: 'Not Ready.',
          detail: 'The deepest resource that is not ready is Namespace/demo (cluster-scoped).',
          evidence: ['Status: Deleting', 'Reason: Deleting', 'Message: v1 Namespace "demo" (cluster-scoped) is being deleted.', `Path: ${nodeId('v1', 'Namespace', '', 'demo')}`],
        },
      ]);
    });
  });
});
