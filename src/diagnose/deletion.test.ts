import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildTrace } from '../trace/build';
import { rollup, type RolledUpNode } from '../trace/rollup';
import { DEFAULT_STUCK_THRESHOLD_MS } from '../trace/status';
import type { K8sEvent, K8sObject } from '../trace/types';
import { DEFAULT_RULES, diagnose, type DiagnosisContext } from './index';
import { DELETION_RULES, IN_USE_LABEL, blockedByUsageRule, deletionPolicyRule, finalizerWaitRule } from './deletion';

const FIXTURES_DIR = join(import.meta.dirname, '../../fixtures/');

interface Fixture {
  description: string;
  objects: K8sObject[];
  events: K8sEvent[];
}

function loadFixture(file: string): Fixture {
  return JSON.parse(readFileSync(join(FIXTURES_DIR, file), 'utf8')) as Fixture;
}

const FIXTURE = 'diagnose-deletion.json';
/** When the composite and its Bucket of the fixture were asked to be deleted. */
const DELETED_AT = Date.parse('2026-12-10T13:00:00Z');
/** The injected clock: twenty minutes after the deletion was requested, past the ten minute threshold. */
const NOW = DELETED_AT + 20 * 60_000;

const fixture = loadFixture(FIXTURE);
const composite = fixture.objects.find((object) => object.kind === 'App')!;
const bucket = fixture.objects.find((object) => object.kind === 'Bucket')!;
const usage = fixture.objects.find((object) => object.kind === 'Usage')!;

/** Rolls up the fixture as the trace view does. */
function rollupFixture(): RolledUpNode {
  return rollup(buildTrace(composite, fixture.objects, fixture.events)).root;
}

/** Rolls up `object` as the root of its own trace: the way to get a node for one object. */
function nodeOf(object: K8sObject, related: K8sObject[] = []): RolledUpNode {
  return rollup(buildTrace(object, [object, ...related])).root;
}

/** The context the rules get for the fixture: its clock and every object of the fixture as related objects. */
function fixtureContext(now: number = NOW): DiagnosisContext {
  return { now, relatedObjects: fixture.objects };
}

/** The fixture's objects as related objects, without a clock. */
const NO_CLOCK: DiagnosisContext = { relatedObjects: fixture.objects };

/** A rule's findings, reduced to their codes. */
function codesOf(node: RolledUpNode, rule: typeof blockedByUsageRule, ctx: DiagnosisContext = fixtureContext()): string[] {
  return rule(node, ctx).map((diagnosis) => diagnosis.code);
}

describe('deletion rules', () => {
  describe('DELETION_RULES', () => {
    it('names the usage, the finalizer wait and the deletion policy of the composed resource held by a Usage', () => {
      const child = rollupFixture().children.find((node) => node.kind === 'Bucket')!;

      expect(child.nodeStatus).toBe('Deleting');
      expect(diagnose(child, DELETION_RULES, fixtureContext()).map((diagnosis) => diagnosis.code)).toEqual([
        'BlockedByUsage',
        'FinalizerWait',
        'DeletionPolicy',
      ]);
    });

    it('finds no usage on the composite itself, only the wait and its policy', () => {
      expect(codesOf(rollupFixture(), (node, ctx) => diagnose(node, DELETION_RULES, ctx))).toEqual(['FinalizerWait', 'DeletionPolicy']);
    });

    it('leaves the node, the context and the related objects untouched', () => {
      const node = rollupFixture();
      const ctx = fixtureContext();
      const before = JSON.stringify([node, ctx]);

      diagnose(node, DELETION_RULES, ctx);

      expect(JSON.stringify([node, ctx])).toBe(before);
    });

    it('can be combined with the default rules without changing their findings', () => {
      const node = rollupFixture();
      const baseline = diagnose(node, DEFAULT_RULES, fixtureContext());

      expect(diagnose(node, [...DEFAULT_RULES, ...DELETION_RULES], fixtureContext()).slice(0, baseline.length)).toEqual(baseline);
    });

    it('imports no React and no Headlamp code', () => {
      const source = readFileSync(join(import.meta.dirname, 'deletion.ts'), 'utf8');

      expect(source).not.toMatch(/from ['"](react|react-dom|@kinvolk\/headlamp-plugin|@headlamp-k8s|@mui)/);
    });
  });

  describe('blockedByUsageRule', () => {
    it('names the Usage that holds the resource and the resource that needs it', () => {
      const child = rollupFixture().children.find((node) => node.kind === 'Bucket')!;

      expect(blockedByUsageRule(child, fixtureContext())).toEqual([
        {
          code: 'BlockedByUsage',
          severity: 'error',
          title: 'Deletion is blocked by a usage.',
          detail:
            'Bucket/demo-app-bucket in namespace demo is being deleted but Usage/protect-bucket in namespace demo still needs it ' +
            'for ConfigMap/demo-app-config in namespace demo. It is removed once that usage, or the ConfigMap that needs it, is deleted.',
          evidence: [
            'Status: Deleting',
            `Label: ${IN_USE_LABEL}=true`,
            `Usage: apiextensions.crossplane.io/v1beta1 Usage "protect-bucket" in namespace "demo"`,
            `In use by: v1 ConfigMap "demo-app-config" in namespace "demo"`,
          ],
        },
      ]);
    });

    it('matches a ClusterUsage by name only, without the label', () => {
      const providerConfig: K8sObject = {
        apiVersion: 'storage.example.org/v1beta1',
        kind: 'ProviderConfig',
        metadata: { name: 'default', deletionTimestamp: '2026-12-10T13:00:00Z' },
      };
      const clusterUsage: K8sObject = {
        apiVersion: 'apiextensions.crossplane.io/v1beta1',
        kind: 'ClusterUsage',
        metadata: { name: 'keep-default' },
        spec: {
          of: { apiVersion: 'storage.example.org/v1beta1', kind: 'ProviderConfig', resourceSelector: { name: 'default' } },
          by: {
            apiVersion: 'storage.example.org/v1beta1',
            kind: 'Bucket',
            resourceRef: { name: 'demo-app-bucket', namespace: 'demo' },
          },
        },
      };

      const [diagnosis] = blockedByUsageRule(nodeOf(providerConfig, [clusterUsage]), { relatedObjects: [providerConfig, clusterUsage] });

      expect(diagnosis.detail).toBe(
        'ProviderConfig/default (cluster-scoped) is being deleted but ClusterUsage/keep-default (cluster-scoped) still needs it ' +
          'for Bucket/demo-app-bucket in namespace demo. It is removed once that usage, or the Bucket that needs it, is deleted.'
      );
      expect(diagnosis.evidence).toEqual([
        'Status: Deleting',
        `Usage: apiextensions.crossplane.io/v1beta1 ClusterUsage "keep-default" (cluster-scoped)`,
        `In use by: storage.example.org/v1beta1 Bucket "demo-app-bucket" in namespace "demo"`,
      ]);
    });

    it('falls back to the label when no Usage is among the related objects', () => {
      const child = rollupFixture().children.find((node) => node.kind === 'Bucket')!;
      const [diagnosis] = blockedByUsageRule(child, { relatedObjects: [bucket] });

      expect(diagnosis.severity).toBe('error');
      expect(diagnosis.detail).toContain(`carries the "${IN_USE_LABEL}" label`);
      expect(diagnosis.evidence).toEqual(['Status: Deleting', `Label: ${IN_USE_LABEL}=true`]);
    });

    it('stays silent on a node that is not being deleted, label or Usage notwithstanding', () => {
      const healthy = loadFixture('healthy.json');
      const deployment = healthy.objects.find((object) => object.kind === 'Deployment')!;
      const labelled: K8sObject = { ...deployment, metadata: { ...deployment.metadata, labels: { [IN_USE_LABEL]: 'true' } } };
      const root = rollup(buildTrace(healthy.objects[0], [...healthy.objects, labelled])).root;
      const child = root.children.find((node) => node.kind === 'Deployment')!;

      expect(child.nodeStatus).toBe('Ready');
      expect(blockedByUsageRule(child, { relatedObjects: [labelled, usage] })).toEqual([]);
    });

    it('stays silent when a Usage selects another resource', () => {
      const other: K8sObject = {
        ...usage,
        spec: { of: { apiVersion: bucket.apiVersion, kind: bucket.kind, resourceRef: { name: 'other-bucket' } } },
      };
      const unlabelled: K8sObject = { ...bucket, metadata: { ...bucket.metadata, labels: { 'crossplane.io/composite': 'demo-app' } } };

      expect(blockedByUsageRule(nodeOf(unlabelled), { relatedObjects: [unlabelled, other] })).toEqual([]);
    });

    it('stays silent on a composite that is Deleting only because a composed resource is, unless a Usage holds the composite itself', () => {
      const root = rollupFixture();

      expect(root.nodeStatus).toBe('Deleting');
      expect(blockedByUsageRule(root, fixtureContext())).toEqual([]);
    });

    it('uses the node status when the object is not among the related objects', () => {
      const child = rollupFixture().children.find((node) => node.kind === 'Bucket')!;

      expect(blockedByUsageRule(child, { relatedObjects: [usage] })).toHaveLength(1);
      expect(blockedByUsageRule(rollupFixture().children.find((node) => node.kind === 'Bucket')!, { relatedObjects: [] })).toEqual([]);
    });
  });

  describe('finalizerWaitRule', () => {
    it('lists the finalizers still on the resource after the threshold', () => {
      const child = rollupFixture().children.find((node) => node.kind === 'Bucket')!;

      expect(finalizerWaitRule(child, fixtureContext())).toEqual([
        {
          code: 'FinalizerWait',
          severity: 'warn',
          title: 'Waiting for 2 finalizers.',
          detail:
            'Bucket/demo-app-bucket in namespace demo has been deleting for 20 minutes, longer than the threshold of 10 minutes, ' +
            'and still has 2 finalizers: finalizer.example.io/cleanup, finalizer.example.io/telemetry. ' +
            'Kubernetes removes it only once every finalizer has been removed.',
          evidence: [
            'Status: Deleting',
            'Deletion requested: 2026-12-10T13:00:00Z',
            'Deleting for: 20 minutes',
            'Threshold: 10 minutes',
            'Finalizer: finalizer.example.io/cleanup',
            'Finalizer: finalizer.example.io/telemetry',
          ],
        },
      ]);
    });

    it('uses the threshold of the context over the default', () => {
      const child = rollupFixture().children.find((node) => node.kind === 'Bucket')!;

      expect(codesOf(child, finalizerWaitRule, { ...fixtureContext(), stuckThresholdMs: 30 * 60_000 })).toEqual([]);
      expect(finalizerWaitRule(child, { ...fixtureContext(), stuckThresholdMs: 19 * 60_000 })[0].evidence).toContain(
        'Threshold: 19 minutes'
      );
    });

    it('stays silent while the deletion is younger than the threshold, or exactly at it', () => {
      const root = rollupFixture();

      expect(codesOf(root, finalizerWaitRule, fixtureContext(DELETED_AT + 5 * 60_000))).toEqual([]);
      expect(codesOf(root, finalizerWaitRule, fixtureContext(DELETED_AT + DEFAULT_STUCK_THRESHOLD_MS))).toEqual([]);
    });

    it('stays silent without a clock', () => {
      expect(codesOf(rollupFixture(), finalizerWaitRule, NO_CLOCK)).toEqual([]);
    });

    it('stays silent without finalizers', () => {
      const child = rollupFixture().children.find((node) => node.kind === 'Bucket')!;
      const bare: K8sObject = { ...bucket, metadata: { ...bucket.metadata, finalizers: [] } };

      expect(codesOf(child, finalizerWaitRule, { now: NOW, relatedObjects: [bare] })).toEqual([]);
    });

    it('stays silent on a resource that is not being deleted although it has finalizers', () => {
      const healthy = loadFixture('healthy.json');
      const deployment = healthy.objects.find((object) => object.kind === 'Deployment')!;
      const finalised: K8sObject = { ...deployment, metadata: { ...deployment.metadata, finalizers: ['finalizer.example.io/cleanup'] } };
      const root = rollup(buildTrace(healthy.objects[0], [...healthy.objects, finalised])).root;
      const child = root.children.find((node) => node.kind === 'Deployment')!;

      expect(codesOf(child, finalizerWaitRule, { now: NOW, relatedObjects: [finalised] })).toEqual([]);
    });
  });

  describe('deletionPolicyRule', () => {
    it('reports the policy Crossplane v2.5 writes to the status, as information', () => {
      const root = rollupFixture();

      expect(deletionPolicyRule(root, fixtureContext())).toEqual([
        {
          code: 'DeletionPolicy',
          severity: 'info',
          title: 'Deletion policy: Delete.',
          detail:
            'App/demo-app in namespace demo is being deleted with deletion policy Delete. ' +
            'Crossplane deletes it from the provider once nothing blocks the deletion.',
          evidence: [
            'Status: Deleting',
            'Deletion policy: Delete',
            'Read from: status.crossplane.deletionPolicy',
            'Reason: Deleting',
            'Message: Resource is being deleted',
          ],
        },
      ]);
    });

    it('falls back to spec.deletionPolicy and explains the other well-known policy', () => {
      const child = rollupFixture().children.find((node) => node.kind === 'Bucket')!;
      const [diagnosis] = deletionPolicyRule(child, fixtureContext());

      expect(diagnosis.severity).toBe('info');
      expect(diagnosis.title).toBe('Deletion policy: Orphan.');
      expect(diagnosis.detail).toContain('Crossplane leaves it in the provider; it must be removed by hand.');
      expect(diagnosis.evidence).toContain('Read from: spec.deletionPolicy');
    });

    it('names a policy it does not know without explaining it wrongly', () => {
      const declared: K8sObject = { ...bucket, spec: { deletionPolicy: 'WaitForTermination' }, status: {} };

      expect(deletionPolicyRule(nodeOf(declared), { relatedObjects: [declared] })[0].detail).toContain(
        'Crossplane applies the "WaitForTermination" policy when it removes the resource.'
      );
    });

    it('stays silent on a resource that is not being deleted although it declares a policy', () => {
      const healthy = loadFixture('healthy.json');
      const deployment = healthy.objects.find((object) => object.kind === 'Deployment')!;
      const declared: K8sObject = { ...deployment, spec: { ...deployment.spec, deletionPolicy: 'Delete' } };
      const root = rollup(buildTrace(healthy.objects[0], [...healthy.objects, declared])).root;
      const child = root.children.find((node) => node.kind === 'Deployment')!;

      expect(codesOf(child, deletionPolicyRule, { relatedObjects: [declared] })).toEqual([]);
    });

    it('stays silent on a resource being deleted without a policy', () => {
      const declared: K8sObject = { ...bucket, spec: {}, status: {} };

      expect(codesOf(nodeOf(declared), deletionPolicyRule, { relatedObjects: [declared] })).toEqual([]);
    });
  });
});
