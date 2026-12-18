import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildTrace } from '../trace/build';
import { rollup, type RolledUpNode } from '../trace/rollup';
import type { K8sCondition, K8sEvent, K8sObject } from '../trace/types';
import { diagnose, type DiagnosisContext } from './index';
import { PROVIDER_RULES, externalApiErrorRule, kindInactiveRule, providerConfigMissingRule, providerUnhealthyRule } from './provider';

interface Fixture {
  description: string;
  objects: K8sObject[];
  events: K8sEvent[];
}

const fixture = JSON.parse(readFileSync(join(import.meta.dirname, '../../fixtures/diagnose-provider.json'), 'utf8')) as Fixture;

/** The composite of the fixture, the trace root. */
const COMPOSITE = fixture.objects.find((object) => object.kind === 'App') as K8sObject;
/** The managed resource of the fixture: the composed `Bucket`, the node every rule is given. */
const BUCKET = fixture.objects.find((object) => object.kind === 'Bucket') as K8sObject;
const DEFINITION = fixture.objects.find((object) => object.kind === 'ManagedResourceDefinition') as K8sObject;
const PROVIDER = fixture.objects.find((object) => object.kind === 'Provider') as K8sObject;

const EXTERNAL_MESSAGE = '403 InvalidClientTokenId: The security token included in the request is invalid';

function condition(type: string, status: K8sCondition['status'], reason?: string, message?: string): K8sCondition {
  return { type, status, ...(reason === undefined ? {} : { reason }), ...(message === undefined ? {} : { message }) };
}

/** The object with other conditions; the object itself is left alone. */
function withConditions(object: K8sObject, conditions: K8sCondition[]): K8sObject {
  return { ...object, status: { conditions } };
}

/** A `Provider` with the given conditions. */
function provider(conditions: K8sCondition[], name = 'storage-provider'): K8sObject {
  return { apiVersion: 'pkg.crossplane.io/v1', kind: 'Provider', metadata: { name }, status: { conditions } };
}

/** A healthy, installed provider that starts on demand. */
const AWAITING_ACTIVATION = [
  condition('Installed', 'True', 'Installed'),
  condition('Healthy', 'True', 'Healthy'),
  condition('RuntimeActive', 'False', 'AwaitingActivation'),
];

/** The rolled-up composite of the fixture, with the given events. */
function rolledUp(events: K8sEvent[] = fixture.events): RolledUpNode {
  return rollup(buildTrace(COMPOSITE, fixture.objects, events)).root;
}

/** The `Bucket` node of the fixture, with the given events. */
function bucket(events: K8sEvent[] = fixture.events): RolledUpNode {
  const child = rolledUp(events).children.find((node) => node.kind === 'Bucket');
  if (!child) {
    throw new Error('the fixture has no Bucket under its composite');
  }
  return child;
}

/** What the trace view passes to the rules: the node's own object, its definition and its provider. */
function context(relatedObjects: K8sObject[] = [BUCKET, DEFINITION, PROVIDER]): DiagnosisContext {
  return { relatedObjects };
}

function codes(node: RolledUpNode, ctx: DiagnosisContext, rules: readonly typeof providerUnhealthyRule[] = PROVIDER_RULES): string[] {
  return diagnose(node, rules, ctx).map((diagnosis) => diagnosis.code);
}

/** An activation policy that selects definitions by name or by label. */
function policy(name: string, selector: Record<string, unknown>, state?: string): K8sObject {
  return {
    apiVersion: 'apiextensions.crossplane.io/v1',
    kind: 'ManagedResourceActivationPolicy',
    metadata: { name },
    spec: { ...(state === undefined ? {} : { state }), selector },
  };
}

describe('the provider-side rules', () => {
  describe('providerConfigMissingRule', () => {
    it('fires on the fixture, whose Bucket refers to a ProviderConfig the cluster does not have, as its Synced condition says', () => {
      const [diagnosis, ...rest] = providerConfigMissingRule(bucket(), context());

      expect(rest).toEqual([]);
      expect(diagnosis?.code).toBe('ProviderConfigMissing');
      expect(diagnosis?.severity).toBe('error');
      expect(diagnosis?.detail).toBe(
        'Bucket/demo-bucket in namespace demo uses the provider configuration ProviderConfig demo-config in namespace demo, ' +
          'which the cluster does not have. Create it, or point spec.providerConfigRef at one that exists.'
      );
      expect(diagnosis?.evidence).toEqual([
        'Provider config: ProviderConfig demo-config in namespace demo',
        'Referenced by: spec.providerConfigRef',
        'Synced: False (ReconcileError): connect failed: cannot get ProviderConfig "demo-config": not found',
      ]);
    });

    it('does not fire when the referenced ProviderConfig is among the related objects', () => {
      const demoConfig: K8sObject = { apiVersion: 'example.org/v1beta1', kind: 'ProviderConfig', metadata: { name: 'demo-config', namespace: 'demo' } };

      expect(providerConfigMissingRule(bucket(), context([BUCKET, DEFINITION, PROVIDER, demoConfig]))).toEqual([]);
    });

    it('fires without any event when the cluster returned other provider configs but not the referenced one', () => {
      const other: K8sObject = { apiVersion: 'example.org/v1beta1', kind: 'ProviderConfig', metadata: { name: 'other', namespace: 'demo' } };
      const [diagnosis] = providerConfigMissingRule(bucket([]), context([BUCKET, other]));

      expect(diagnosis?.code).toBe('ProviderConfigMissing');
      expect(diagnosis?.evidence[0]).toBe('Provider config: ProviderConfig demo-config in namespace demo');
    });

    it('names the default config when the object was not passed and an event says the provider cannot be reached', () => {
      const connect: K8sEvent = {
        apiVersion: 'v1',
        kind: 'Event',
        metadata: { name: 'demo-bucket.18', namespace: 'demo' },
        involvedObject: { apiVersion: BUCKET.apiVersion, kind: 'Bucket', name: 'demo-bucket', namespace: 'demo' },
        type: 'Warning',
        reason: 'CannotConnectToProvider',
        message: 'connect failed: cannot get ProviderConfig "default": not found',
      };
      const [diagnosis] = providerConfigMissingRule(bucket([connect]), context([DEFINITION]));

      expect(diagnosis?.evidence).toEqual([
        'Provider config: ProviderConfig default in namespace demo',
        'Referenced by: spec.providerConfigRef (Crossplane\'s default, default; the object was not passed)',
        'Event: CannotConnectToProvider: connect failed: cannot get ProviderConfig "default": not found',
      ]);
    });

    it('names a ClusterProviderConfig without a namespace for a cluster-scoped resource', () => {
      const clusterBucket: K8sObject = {
        apiVersion: 'storage.example.org/v1beta1',
        kind: 'ClusterBucket',
        metadata: { name: 'demo-bucket' },
        spec: { providerConfigRef: { kind: 'ClusterProviderConfig', name: 'demo-config' } },
      };
      const listed: K8sObject = { apiVersion: 'example.org/v1beta1', kind: 'ClusterProviderConfig', metadata: { name: 'other' } };
      const node = rollup(buildTrace(clusterBucket, [clusterBucket])).root;

      const [diagnosis] = providerConfigMissingRule(node, context([clusterBucket, listed]));

      expect(diagnosis?.evidence[0]).toBe('Provider config: ClusterProviderConfig demo-config');
    });

    it('does not fire when no config is listed and neither an event nor a condition says the config is missing', () => {
      const silent = withConditions(BUCKET, [condition('Ready', 'False', 'Creating')]);

      expect(providerConfigMissingRule(bucket([]), context([DEFINITION, PROVIDER]))).toEqual([]);
      expect(providerConfigMissingRule(bucket([]), context([silent, DEFINITION]))).toEqual([]);
    });

    it('does not fire on a node that is not a managed resource', () => {
      expect(providerConfigMissingRule(rolledUp(), context([COMPOSITE, DEFINITION, PROVIDER]))).toEqual([]);
    });
  });

  describe('providerUnhealthyRule', () => {
    it('fires on the fixture, whose Provider is not Healthy', () => {
      const [diagnosis, ...rest] = providerUnhealthyRule(bucket(), context());

      expect(rest).toEqual([]);
      expect(diagnosis?.code).toBe('ProviderUnhealthy');
      expect(diagnosis?.severity).toBe('error');
      expect(diagnosis?.detail).toBe(
        'Bucket/demo-bucket in namespace demo is served by Provider/storage-provider, which reports Healthy as False. ' +
          'Fix the provider first: a managed resource of an unhealthy provider does not become Ready.'
      );
      expect(diagnosis?.evidence).toEqual([
        'Provider: Provider/storage-provider',
        'Healthy: False (UnhealthyRevision): The ProviderRevision storage-provider-8f7d2c1a is unhealthy: health check timed out',
      ]);
    });

    it('raises no error for RuntimeActive=False with reason AwaitingActivation, which is neutral', () => {
      const awaiting = provider(AWAITING_ACTIVATION);
      const node = bucket();

      expect(providerUnhealthyRule(node, context([BUCKET, DEFINITION, awaiting]))).toEqual([]);
      expect(codes(node, context([BUCKET, DEFINITION, awaiting]))).not.toContain('ProviderUnhealthy');
    });

    it.each<[string, K8sCondition[]]>([
      ['installed and healthy', [condition('Installed', 'True', 'Installed'), condition('Healthy', 'True', 'Healthy')]],
      ['running its active revision', [...AWAITING_ACTIVATION, { type: 'RuntimeActive', status: 'True', reason: 'Active' }]],
      ['still without conditions', []],
    ])('says nothing for a provider that is %s', (_description, conditions) => {
      expect(providerUnhealthyRule(bucket(), context([BUCKET, DEFINITION, provider(conditions)]))).toEqual([]);
    });

    it('fires on Installed=False and on a RuntimeActive that is false for another reason', () => {
      const broken = provider([
        condition('Installed', 'False', 'InstallFailed', 'package pull failed'),
        condition('RuntimeActive', 'False', 'ActivationError', 'cannot start'),
      ]);
      const [diagnosis] = providerUnhealthyRule(bucket(), context([BUCKET, DEFINITION, broken]));

      expect(diagnosis?.evidence).toEqual([
        'Provider: Provider/storage-provider',
        'Installed: False (InstallFailed): package pull failed',
        'RuntimeActive: False (ActivationError): cannot start',
      ]);
    });

    it('judges a ProviderRevision by its Ready and Healthy conditions', () => {
      const revision = (conditions: K8sCondition[]): K8sObject => ({ apiVersion: 'pkg.crossplane.io/v1', kind: 'ProviderRevision', metadata: { name: 'storage-provider-8f7d2c1a' }, spec: { crossplane: { provider: 'storage-provider', revision: 1 } }, status: { conditions } });
      const healthy = revision([condition('Ready', 'True', 'HealthyRevision'), condition('Healthy', 'True')]);
      const unhealthy = revision([condition('Ready', 'False', 'UnhealthyRevision', 'health check failed'), condition('Healthy', 'False', 'UnhealthyProvider', 'health check failed')]);

      expect(providerUnhealthyRule(bucket(), context([BUCKET, DEFINITION, healthy]))).toEqual([]);
      const [diagnosis] = providerUnhealthyRule(bucket(), context([BUCKET, DEFINITION, unhealthy]));
      expect(diagnosis?.evidence).toEqual([
        'ProviderRevision: ProviderRevision/storage-provider-8f7d2c1a',
        'Ready: False (UnhealthyRevision): health check failed',
        'Healthy: False (UnhealthyProvider): health check failed',
      ]);
    });

    it('says nothing when several providers are listed and the definition names none of them', () => {
      const other = provider(AWAITING_ACTIVATION, 'network-provider');

      expect(providerUnhealthyRule(bucket(), context([BUCKET, DEFINITION, PROVIDER, other]))).toEqual([]);
    });

    it('judges the provider the definition names when several are listed', () => {
      const other = provider(AWAITING_ACTIVATION, 'network-provider');
      const naming = { ...DEFINITION, spec: { ...DEFINITION.spec, providerRef: { name: 'network-provider' } } };

      const broken = provider([condition('Installed', 'True', 'Installed'), condition('Healthy', 'False', 'UnhealthyRevision', 'health check failed')], 'network-provider');
      expect(providerUnhealthyRule(bucket(), context([BUCKET, naming, PROVIDER, other]))).toEqual([]);
      const [diagnosis] = providerUnhealthyRule(bucket(), context([BUCKET, naming, broken, provider(AWAITING_ACTIVATION)]));
      expect(diagnosis?.evidence[0]).toBe('Provider: Provider/network-provider');
    });

    it('says nothing without a provider, and on a node that is not a managed resource', () => {
      expect(providerUnhealthyRule(bucket(), context([BUCKET, DEFINITION]))).toEqual([]);
      expect(providerUnhealthyRule(rolledUp(), context([COMPOSITE, DEFINITION, PROVIDER]))).toEqual([]);
    });
  });

  describe('kindInactiveRule', () => {
    it('fires on the fixture, whose definition is not Established, and says that no policy selects it', () => {
      const [diagnosis, ...rest] = kindInactiveRule(bucket(), context());

      expect(rest).toEqual([]);
      expect(diagnosis?.code).toBe('KindInactive');
      expect(diagnosis?.severity).toBe('error');
      expect(diagnosis?.detail).toBe(
        'ManagedResourceDefinition/buckets.storage.example.org defines Bucket in group storage.example.org and is not usable: ' +
          'Established: False (NotEstablished): CRD is not established. ' +
          'The definition is active, but its CustomResourceDefinition is not established yet, so the kind is not served.'
      );
      expect(diagnosis?.evidence).toEqual([
        'ManagedResourceDefinition: buckets.storage.example.org',
        'Established: False (NotEstablished): CRD is not established',
        'ManagedResourceActivationPolicy: none of the listed policies selects buckets.storage.example.org',
      ]);
    });

    it('names the active policy that selects an Inactive definition by name', () => {
      const inactive = withConditions({ ...DEFINITION, spec: { ...DEFINITION.spec, state: 'Inactive' } }, [condition('Established', 'True', 'Established')]);
      const activate = policy('activate-buckets', { matchManagedResourceDefinitionNames: ['buckets.storage.example.org'] });

      expect(kindInactiveRule(bucket(), context([inactive]))[0]?.detail).toBe(
        'ManagedResourceDefinition/buckets.storage.example.org defines Bucket in group storage.example.org and is not usable: ' +
          'State: Inactive (spec.state). Set spec.state to Active on the definition, or create a ManagedResourceActivationPolicy that selects it.'
      );
      expect(kindInactiveRule(bucket(), context([inactive, activate]))[0]?.evidence).toEqual([
        'ManagedResourceDefinition: buckets.storage.example.org',
        'State: Inactive (spec.state)',
        'ManagedResourceActivationPolicy: ManagedResourceActivationPolicy/activate-buckets selects buckets.storage.example.org',
      ]);
    });

    it('names a policy that selects the definition by its labels, and ignores an Inactive policy', () => {
      const inactive = withConditions({ ...DEFINITION, spec: { ...DEFINITION.spec, state: 'Inactive' } }, [condition('Established', 'True', 'Established')]);
      const labelled = {
        ...inactive,
        metadata: { ...inactive.metadata, labels: { 'example.org/activate': 'true' } },
      };
      const byLabel = policy('activate-labelled', { matchManagedResourceDefinitionLabels: { 'example.org/activate': 'true' } });
      const disabled = policy('disabled', { matchManagedResourceDefinitionNames: ['buckets.storage.example.org'] }, 'Inactive');
      const [diagnosis] = kindInactiveRule(bucket(), context([labelled, disabled]));

      expect(diagnosis?.evidence.at(-1)).toBe(
        'ManagedResourceActivationPolicy: none of the listed policies selects buckets.storage.example.org'
      );
      expect(kindInactiveRule(bucket(), context([labelled, byLabel]))[0]?.evidence.at(-1)).toBe(
        'ManagedResourceActivationPolicy: ManagedResourceActivationPolicy/activate-labelled selects buckets.storage.example.org'
      );
    });

    it.each<[string, K8sObject]>([
      ['active and established', withConditions(DEFINITION, [condition('Established', 'True', 'Established')])],
      ['active without an Established condition yet', withConditions(DEFINITION, [])],
      ['active while its CRD is still establishing, which reports Established as Unknown', withConditions(DEFINITION, [condition('Established', 'Unknown', 'NotEstablished')])],
    ])('says nothing for a definition that is %s', (_description, definition) => {
      expect(kindInactiveRule(bucket(), context([definition]))).toEqual([]);
    });

    it('says nothing without a definition of the kind', () => {
      expect(kindInactiveRule(bucket(), context([BUCKET, PROVIDER]))).toEqual([]);
    });
  });

  describe('externalApiErrorRule', () => {
    it('fires on the fixture for the event and for the failed asynchronous operation, with the full provider message', () => {
      const diagnoses = externalApiErrorRule(bucket(), context());

      expect(diagnoses.map((diagnosis) => [diagnosis.code, diagnosis.severity, diagnosis.title])).toEqual([
        ['ExternalApiError', 'error', 'The external resource could not be created.'],
        ['ExternalApiError', 'error', 'The external resource could not be applied.'],
      ]);
      expect(diagnoses[0]?.detail).toBe(`Bucket/demo-bucket in namespace demo could not be created in the external provider API: create failed: ${EXTERNAL_MESSAGE}`);
      expect(diagnoses[0]?.evidence).toEqual(['Reported by: Event', 'Reason: CannotCreateExternalResource', `Message: create failed: ${EXTERNAL_MESSAGE}`]);
      expect(diagnoses[1]?.detail).toBe(
        `Bucket/demo-bucket in namespace demo could not be applied in the external provider API: apply failed: create failed: ${EXTERNAL_MESSAGE}`
      );
      expect(diagnoses[1]?.evidence).toEqual([
        'Reported by: Condition LastAsyncOperation',
        'Reason: ApplyFailure',
        `Message: apply failed: create failed: ${EXTERNAL_MESSAGE}`,
      ]);
    });

    it('reports one failure when the event and the condition carry the same message', () => {
      const node = bucket();
      const own = withConditions(BUCKET, [condition('LastAsyncOperation', 'False', 'ApplyFailure', `create failed: ${EXTERNAL_MESSAGE}`)]);

      const [diagnosis, ...rest] = externalApiErrorRule(node, context([own]));

      expect(rest).toEqual([]);
      expect(diagnosis?.title).toBe('The external resource could not be created.');
      expect(diagnosis?.evidence[0]).toBe('Reported by: Event, Condition LastAsyncOperation');
    });

    it.each<[string, string, string]>([
      ['CannotObserveExternalResource', 'observed', 'observe failed: 403'],
      ['CannotUpdateExternalResource', 'updated', 'update failed: 429'],
      ['CannotDeleteExternalResource', 'deleted', 'delete failed: 500'],
    ])('names what could not be done for a %s event', (reason, verb, message) => {
      const event: K8sEvent = {
        apiVersion: 'v1',
        kind: 'Event',
        metadata: { name: 'demo-bucket.19', namespace: 'demo' },
        involvedObject: { apiVersion: BUCKET.apiVersion, kind: 'Bucket', name: 'demo-bucket', namespace: 'demo' },
        type: 'Warning',
        reason,
        message,
      };

      expect(externalApiErrorRule(bucket([event]), {})).toEqual([
        expect.objectContaining({ code: 'ExternalApiError', title: `The external resource could not be ${verb}.`, detail: `Bucket/demo-bucket in namespace demo could not be ${verb} in the external provider API: ${message}` }),
      ]);
    });

    it('reports a failed destroy from the condition alone', () => {
      const own = withConditions(BUCKET, [condition('LastAsyncOperation', 'False', 'DestroyFailure', 'destroy failed: 409')]);

      expect(externalApiErrorRule(bucket([]), context([own]))).toEqual([
        {
          code: 'ExternalApiError',
          severity: 'error',
          title: 'The external resource could not be destroyed.',
          detail: 'Bucket/demo-bucket in namespace demo could not be destroyed in the external provider API: destroy failed: 409',
          evidence: ['Reported by: Condition LastAsyncOperation', 'Reason: DestroyFailure', 'Message: destroy failed: 409'],
        },
      ]);
    });

    it('says nothing when the last operation succeeded and no event reports a failure', () => {
      const own = withConditions(BUCKET, [condition('LastAsyncOperation', 'True', 'ApplySucceeded')]);

      expect(externalApiErrorRule(bucket([]), context([own]))).toEqual([]);
    });
  });

  describe('PROVIDER_RULES', () => {
    it('runs the four rules in order: configuration, provider, kind, then the external calls', () => {
      expect(PROVIDER_RULES).toEqual([providerConfigMissingRule, providerUnhealthyRule, kindInactiveRule, externalApiErrorRule]);
      expect(codes(bucket(), context())).toEqual(['ProviderConfigMissing', 'ProviderUnhealthy', 'KindInactive', 'ExternalApiError', 'ExternalApiError']);
    });

    it('says nothing on the composite, which is not a managed resource', () => {
      expect(codes(rolledUp(), context([COMPOSITE, DEFINITION, PROVIDER]))).toEqual([]);
    });

    it('says nothing on a healthy managed resource', () => {
      const healthy = withConditions(BUCKET, [
        condition('Ready', 'True', 'Available'),
        condition('Synced', 'True', 'ReconcileSuccess'),
        condition('LastAsyncOperation', 'True', 'ApplySucceeded'),
      ]);
      const established = withConditions(DEFINITION, [condition('Established', 'True', 'Established')]);
      const demoConfig: K8sObject = { apiVersion: 'example.org/v1beta1', kind: 'ProviderConfig', metadata: { name: 'demo-config', namespace: 'demo' } };

      expect(codes(bucket([]), context([healthy, established, provider(AWAITING_ACTIVATION), demoConfig]))).toEqual([]);
    });

    it('does not mutate the node or the context', () => {
      const node = bucket();
      const ctx = context();
      const before = JSON.stringify({ node, ctx });

      diagnose(node, PROVIDER_RULES, ctx);

      expect(JSON.stringify({ node, ctx })).toBe(before);
    });
  });
});
