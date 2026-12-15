import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildTrace, nodeId } from './build';
import { isFailingStatus, nodeHealth, rollup, statusSeverity } from './rollup';
import type { K8sCondition, K8sEvent, K8sObject, TraceNode } from './types';
import type { NodeStatus, RolledUpNode } from './rollup';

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

/** Rolls up the trace of the composite (`App/demo-app`) of a fixture. */
function rollupFixture(file: string, unreadableIds?: ReadonlySet<string>) {
  const fixture = loadFixture(file);
  const root = fixture.objects.find((object) => object.kind === 'App');
  if (!root) {
    throw new Error(`${file} has no composite resource`);
  }
  return rollup(buildTrace(root, fixture.objects, fixture.events, unreadableIds));
}

function childOf(node: RolledUpNode, kind: string): RolledUpNode {
  const child = node.children.find((candidate) => candidate.kind === kind);
  if (!child) {
    throw new Error(`no ${kind} child under ${node.id}`);
  }
  return child;
}

function condition(type: string, status: K8sCondition['status'], reason?: string, message?: string): K8sCondition {
  return { type, status, ...(reason === undefined ? {} : { reason }), ...(message === undefined ? {} : { message }) };
}

function object(apiVersion: string, kind: string, conditions?: K8sCondition[], extra: Partial<K8sObject> = {}): K8sObject {
  return { apiVersion, kind, metadata: { name: 'demo-app', namespace: 'demo' }, ...(conditions ? { status: { conditions } } : {}), ...extra };
}

function event(type: string, reason: string, message: string, time?: string): K8sEvent {
  return {
    apiVersion: 'v1',
    kind: 'Event',
    metadata: { name: `${reason}.demo-app`, namespace: 'demo' },
    involvedObject: { kind: 'Deployment', name: 'demo-app', namespace: 'demo' },
    type,
    reason,
    message,
    ...(time === undefined ? {} : { lastTimestamp: time }),
  };
}

/** A trace whose root references one `Deployment`, built from the objects given. */
function traceOf(deployment: K8sObject, events: K8sEvent[] = []): TraceNode {
  const app = object('platform.example.io/v1alpha1', 'App', undefined, {
    spec: { crossplane: { resourceRefs: [{ apiVersion: 'apps/v1', kind: 'Deployment', name: 'demo-app' }] } },
  });
  return buildTrace(app, [deployment], events);
}

describe('rollup', () => {
  describe('fixtures/healthy.json', () => {
    it('is ready at the root and at all four children, with no failing leaf', () => {
      const result = rollupFixture('healthy.json');

      expect(result.status).toBe('ready');
      expect(result.root.id).toBe(ROOT_ID);
      expect(result.root.status).toBe('ready');
      expect(result.root.ownStatus).toBe('ready');
      expect(result.root.children.map((child) => [child.kind, child.status])).toEqual([
        ['Deployment', 'ready'],
        ['HTTPRoute', 'ready'],
        ['ServiceAccount', 'ready'],
        ['Service', 'ready'],
      ]);
      expect(result.failingLeaf).toBeNull();
      expect(result.failingPath).toEqual([]);
    });

    it('exposes the Ready and Synced conditions of the composite', () => {
      const result = rollupFixture('healthy.json');

      expect(result.root.ready).toBe('True');
      expect(result.root.synced).toBe('True');
      expect(result.root.reason).toBeUndefined();
      expect(result.root.message).toBeUndefined();
    });
  });

  describe('fixtures/failing-managed.json', () => {
    it('rolls the failure up to the root', () => {
      const result = rollupFixture('failing-managed.json');

      expect(result.status).toBe('failing');
      expect(result.root.status).toBe('failing');
      expect(result.root.ownStatus).toBe('failing');
      expect(result.root.ready).toBe('False');
      expect(result.root.synced).toBe('True');
      expect(result.root.children.map((child) => child.status)).toEqual(['failing', 'ready', 'ready', 'ready']);
    });

    it('blames Deployment/demo-app for the image pull failure', () => {
      const { failingLeaf, failingPath } = rollupFixture('failing-managed.json');

      expect(failingLeaf).toEqual({
        nodeId: DEPLOYMENT_ID,
        kind: 'Deployment',
        name: 'demo-app',
        namespace: 'demo',
        status: 'failing',
        reason: 'Failed',
        message: 'Failed to pull image "ghcr.io/example/demo-app:v9.9.9": not found',
        path: [ROOT_ID, DEPLOYMENT_ID],
      });
      expect(failingPath).toEqual([ROOT_ID, DEPLOYMENT_ID]);
    });
  });

  describe('fixtures/missing-ref.json', () => {
    it('rolls the failure up to the root and blames the missing HTTPRoute', () => {
      const { status, failingLeaf, failingPath } = rollupFixture('missing-ref.json');

      expect(status).toBe('failing');
      expect(failingLeaf).toEqual({
        nodeId: HTTPROUTE_ID,
        kind: 'HTTPRoute',
        name: 'demo-app',
        namespace: 'demo',
        status: 'missing',
        reason: 'NotFound',
        message: 'gateway.networking.k8s.io/v1 HTTPRoute "demo-app" in namespace "demo" was not found in the cluster.',
        path: [ROOT_ID, HTTPROUTE_ID],
      });
      expect(failingPath).toEqual([ROOT_ID, HTTPROUTE_ID]);
    });

    it('gives the composite the status of a missing child when its own object is not failing', () => {
      const fixture = loadFixture('missing-ref.json');
      const app = fixture.objects[0];
      const unreported = { ...app, status: undefined } as K8sObject;
      const result = rollup(buildTrace(unreported, fixture.objects, fixture.events));

      expect(result.root.ownStatus).toBe('ready');
      expect(result.root.status).toBe('missing');
    });
  });

  describe('own status', () => {
    it.each<[string, K8sCondition, string, string]>([
      ['Ready', condition('Ready', 'False', 'Creating', 'Unready resources: deployment'), 'Creating', 'Unready resources: deployment'],
      ['Synced', condition('Synced', 'False', 'ReconcileError', 'update failed'), 'ReconcileError', 'update failed'],
      ['Available', condition('Available', 'False', 'MinimumReplicasUnavailable', 'no availability'), 'MinimumReplicasUnavailable', 'no availability'],
      ['Progressing', condition('Progressing', 'False', 'ProgressDeadlineExceeded', 'timed out'), 'ProgressDeadlineExceeded', 'timed out'],
      ['Accepted', condition('Accepted', 'False', 'NoMatchingParent', 'no parent'), 'NoMatchingParent', 'no parent'],
      ['ResolvedRefs', condition('ResolvedRefs', 'False', 'RefNotResolved', 'backend not found'), 'RefNotResolved', 'backend not found'],
    ])('is failing when the %s condition is False, even without a Ready condition', (_type, failing, reason, message) => {
      const result = rollup(traceOf(object('apps/v1', 'Deployment', [failing])));

      // The test composite has no conditions of its own, so it is ready until its child fails.
      expect(result.root.ownStatus).toBe('ready');
      expect(result.root.status).toBe('failing');
      expect(result.failingLeaf).toMatchObject({ nodeId: DEPLOYMENT_ID, status: 'failing', reason, message });
      expect(result.failingPath).toEqual([ROOT_ID, DEPLOYMENT_ID]);
    });

    it('prefers Ready over the other failing conditions', () => {
      const result = rollup(traceOf(object('apps/v1', 'Deployment', [condition('Available', 'False', 'A', 'a'), condition('Ready', 'False', 'R', 'r')])));

      expect(result.failingLeaf).toMatchObject({ reason: 'R', message: 'r' });
    });

    it('is failing on a Warning event when the object has no conditions', () => {
      const deployment = object('apps/v1', 'Deployment');
      const result = rollup(traceOf(deployment, [event('Normal', 'Scheduled', 'ok'), event('Warning', 'FailedMount', 'unable to mount volume')]));

      expect(result.root.status).toBe('failing');
      expect(result.failingLeaf).toMatchObject({
        nodeId: DEPLOYMENT_ID,
        status: 'failing',
        reason: 'FailedMount',
        message: 'unable to mount volume',
      });
    });

    it('is failing on a Warning event when no known condition is False', () => {
      const deployment = object('apps/v1', 'Deployment', [condition('ReplicaFailureTarget', 'True')]);
      const result = rollup(traceOf(deployment, [event('Warning', 'BackOff', 'Back-off pulling image')]));

      expect(childOf(result.root, 'Deployment').ownStatus).toBe('failing');
    });

    it('stays ready on an explicit Ready=True even with a Warning event', () => {
      const deployment = object('apps/v1', 'Deployment', [condition('Ready', 'True')]);
      const result = rollup(traceOf(deployment, [event('Warning', 'Failed', 'Failed to pull image')]));

      expect(result.status).toBe('ready');
      expect(result.failingLeaf).toBeNull();
    });

    it.each(['Ready', 'Available', 'Accepted'])('is ready on an explicit %s=True', (type) => {
      const result = rollup(traceOf(object('apps/v1', 'Deployment', [condition(type, 'True')])));

      expect(result.root.children[0].ownStatus).toBe('ready');
    });

    it.each([
      ['conditions that are all unknown', [condition('Ready', 'Unknown', 'Creating', 'still creating')]],
      ['a Synced=True condition only', [condition('Synced', 'True', 'ReconcileSuccess')]],
      ['conditions the trace does not read', [condition('Responsive', 'True')]],
    ])('is unknown with %s, without making the tree unhealthy', (_case, conditions) => {
      const result = rollup(traceOf(object('apps/v1', 'Deployment', conditions)));

      expect(result.root.ownStatus).toBe('ready');
      expect(result.root.status).toBe('ready');
      expect(result.failingLeaf).toBeNull();
      expect(result.failingPath).toEqual([]);
    });

    it('shows the Ready condition reason of an object that is still being created', () => {
      const result = rollup(traceOf(object('apps/v1', 'Deployment', [condition('Ready', 'Unknown', 'Creating', 'waiting for pods')])));

      expect(result.root.children[0]).toMatchObject({ status: 'unknown', reason: 'Creating', message: 'waiting for pods' });
    });

    it('is ready when the object has no conditions', () => {
      const result = rollup(traceOf(object('apps/v1', 'Deployment', [])));

      expect(result.root.children[0].status).toBe('ready');
      expect(result.root.children[0].ready).toBeUndefined();
      expect(result.root.children[0].synced).toBeUndefined();
    });

    it('is not-readable when the object could not be read, with an RBAC hint', () => {
      const result = rollupFixture('missing-ref.json', new Set([HTTPROUTE_ID]));
      const route = childOf(result.root, 'HTTPRoute');

      expect(route.ownStatus).toBe('not-readable');
      expect(result.root.status).toBe('failing');
      expect(result.root.ownStatus).toBe('failing');
      expect(result.failingLeaf).toMatchObject({
        nodeId: HTTPROUTE_ID,
        status: 'not-readable',
        reason: 'NotReadable',
        message: 'gateway.networking.k8s.io/v1 HTTPRoute "demo-app" in namespace "demo" could not be read: the current user is probably not allowed to get gateway.networking.k8s.io/v1 HTTPRoute (RBAC).',
      });
      expect(result.failingPath).toEqual([ROOT_ID, HTTPROUTE_ID]);
    });

    it('describes a missing cluster-scoped object without a namespace', () => {
      const result = rollup({
        id: nodeId('v1', 'Namespace', '', 'reader'),
        apiVersion: 'v1',
        kind: 'Namespace',
        name: 'reader',
        namespace: '',
        presence: 'missing',
        events: [],
        children: [],
      });

      expect(result.failingLeaf).toMatchObject({
        kind: 'Namespace',
        namespace: '',
        message: 'v1 Namespace "reader" (cluster-scoped) was not found in the cluster.',
      });
    });
  });

  describe('Warning events as failure detail', () => {
    it('prefers the latest Warning event', () => {
      const deployment = object('apps/v1', 'Deployment', [condition('Ready', 'False', 'Unready', 'not ready')]);
      const result = rollup(
        traceOf(deployment, [
          event('Warning', 'Failed', 'first failure', '2026-12-10T13:14:15Z'),
          event('Warning', 'BackOff', 'latest failure', '2026-12-10T13:15:15Z'),
        ])
      );

      expect(result.failingLeaf).toMatchObject({ reason: 'BackOff', message: 'latest failure' });
    });

    it('keeps the condition when its message already contains the event message', () => {
      const deployment = object('apps/v1', 'Deployment', [condition('Ready', 'False', 'ReconcileError', 'update failed: cannot update release: boom')]);
      const result = rollup(traceOf(deployment, [event('Warning', 'UpdateFailed', 'cannot update release: boom')]));

      expect(result.failingLeaf).toMatchObject({ reason: 'ReconcileError', message: 'update failed: cannot update release: boom' });
    });

    it('keeps the condition when it has the same reason as the event', () => {
      const deployment = object('apps/v1', 'Deployment', [condition('Ready', 'False', 'Failed', 'pulling failed')]);
      const result = rollup(traceOf(deployment, [event('Warning', 'Failed', 'something else')]));

      expect(result.failingLeaf).toMatchObject({ reason: 'Failed', message: 'pulling failed' });
    });

    it('ignores Normal events', () => {
      const deployment = object('apps/v1', 'Deployment');
      const result = rollup(traceOf(deployment, [event('Normal', 'Scheduled', 'Successfully assigned')]));

      expect(childOf(result.root, 'Deployment').ownStatus).toBe('ready');
    });
  });

  describe('rolled-up status', () => {
    const app = object('platform.example.io/v1alpha1', 'App', [condition('Ready', 'True'), condition('Synced', 'True', 'ReconcileSuccess')], {
      spec: { crossplane: { resourceRefs: [{ apiVersion: 'apps/v1', kind: 'Deployment', name: 'demo-app' }] } },
    });

    it('keeps ownStatus for a healthy parent that rolls up a failing child', () => {
      const deployment = object('apps/v1', 'Deployment', [condition('Available', 'False', 'MinimumReplicasUnavailable', 'none')]);
      const result = rollup(buildTrace(app, [deployment]));

      expect(result.root.status).toBe('failing');
      expect(result.root.ownStatus).toBe('ready');
      expect(result.root.ready).toBe('True');
      expect(result.root.synced).toBe('True');
    });

    it("does not let an unknown child change its parent's status", () => {
      const deployment = object('apps/v1', 'Deployment', [condition('Ready', 'Unknown', 'Creating')]);
      const result = rollup(buildTrace(app, [deployment]));

      expect(childOf(result.root, 'Deployment').status).toBe('unknown');
      expect(result.root.status).toBe('ready');
      expect(result.status).toBe('ready');
    });

    it('is unknown for a parent that is unknown itself, whatever its children say', () => {
      const unknownApp = { ...app, status: { conditions: [condition('Ready', 'Unknown', 'Creating')] } } as K8sObject;
      const result = rollup(buildTrace(unknownApp, [object('apps/v1', 'Deployment', [condition('Available', 'True')])]));

      expect(result.root.status).toBe('unknown');
      expect(result.status).toBe('unknown');
    });

    it('takes the status of the first unhealthy child when the parent itself is not failing', () => {
      const objects = [object('apps/v1', 'Deployment', [condition('Available', 'False', 'MinimumReplicasUnavailable')])];
      const referencing = { ...app, spec: { crossplane: { resourceRefs: [
        { apiVersion: 'v1', kind: 'ConfigMap', name: 'demo-app' },
        { apiVersion: 'apps/v1', kind: 'Deployment', name: 'demo-app' },
      ] } } } as K8sObject;
      const result = rollup(buildTrace(referencing, objects));

      expect(result.root.children.map((child) => child.status)).toEqual(['missing', 'failing']);
      expect(result.root.status).toBe('missing');
      expect(result.failingLeaf?.status).toBe('missing');
    });
  });

  describe('deepest failing leaf', () => {
    const NETWORK_ID = nodeId('platform.example.io/v1alpha1', 'Network', 'demo', 'demo-app');
    const BUCKET_ID = nodeId('example.io/v1beta1', 'Bucket', 'demo', 'demo-app');

    function nested(failing: 'network' | 'bucket' | 'both'): TraceNode {
      const app = object('platform.example.io/v1alpha1', 'App', [condition('Ready', 'False', 'UnreadyResources', 'unready')], {
        spec: { crossplane: { resourceRefs: [{ apiVersion: 'platform.example.io/v1alpha1', kind: 'Network', name: 'demo-app' }] } },
      });
      const network = object('platform.example.io/v1alpha1', 'Network', failing === 'bucket' ? [] : [condition('Ready', 'False', 'Creating', 'not ready')], {
        spec: { crossplane: { resourceRefs: [{ apiVersion: 'example.io/v1beta1', kind: 'Bucket', name: 'demo-app' }] } },
      });
      const bucket = object('example.io/v1beta1', 'Bucket', failing === 'network' ? [condition('Ready', 'True')] : [condition('Synced', 'False', 'ReconcileError', 'bucket unreachable')]);
      return buildTrace(app, [network, bucket]);
    }

    it('picks the deepest failing node when an intermediate composite fails too', () => {
      const result = rollup(nested('both'));

      expect(result.root.children[0].status).toBe('failing');
      expect(result.failingLeaf).toMatchObject({ nodeId: BUCKET_ID, kind: 'Bucket', status: 'failing', reason: 'ReconcileError' });
      expect(result.failingPath).toEqual([ROOT_ID, NETWORK_ID, BUCKET_ID]);
    });

    it('picks the intermediate composite when the deeper leaf is ready', () => {
      const result = rollup(nested('network'));

      expect(result.failingLeaf).toMatchObject({ nodeId: NETWORK_ID, kind: 'Network' });
      expect(result.failingPath).toEqual([ROOT_ID, NETWORK_ID]);
    });

    it('picks the deeper leaf when the intermediate composite has no conditions', () => {
      const result = rollup(nested('bucket'));

      expect(result.root.children[0].status).toBe('failing');
      expect(result.root.children[0].ownStatus).toBe('ready');
      expect(result.failingLeaf).toMatchObject({ nodeId: BUCKET_ID });
    });

    it('picks the first of two failing leaves at the same depth', () => {
      const app = object('platform.example.io/v1alpha1', 'App', undefined, {
        spec: { crossplane: { resourceRefs: [
          { apiVersion: 'v1', kind: 'ConfigMap', name: 'demo-app' },
          { apiVersion: 'v1', kind: 'Secret', name: 'demo-app' },
        ] } },
      });
      const result = rollup(buildTrace(app, []));

      expect(result.failingLeaf).toMatchObject({ kind: 'ConfigMap', path: [ROOT_ID, nodeId('v1', 'ConfigMap', 'demo', 'demo-app')] });
    });

    it('treats the root as the failing leaf when nothing below it fails', () => {
      const app = object('platform.example.io/v1alpha1', 'App', [condition('Ready', 'False', 'Creating', 'first reconcile')]);
      const result = rollup(buildTrace(app, []));

      expect(result.failingLeaf).toMatchObject({ nodeId: ROOT_ID, kind: 'App', path: [ROOT_ID] });
      expect(result.failingPath).toEqual([ROOT_ID]);
    });
  });

  describe('RolledUpNode', () => {
    it('preserves the trace node metadata and events without the object', () => {
      const fixture = loadFixture('failing-managed.json');
      const trace = buildTrace(fixture.objects[0], fixture.objects, fixture.events);
      const { root } = rollup(trace);

      const traceDeployment = trace.children[0];
      const deployment = childOf(root, 'Deployment');
      expect(deployment).toMatchObject({
        id: DEPLOYMENT_ID,
        apiVersion: 'apps/v1',
        kind: 'Deployment',
        name: 'demo-app',
        namespace: 'demo',
        uid: traceDeployment.uid,
        presence: 'present',
        events: fixture.events,
      });
      expect(deployment).not.toHaveProperty('object');
      expect(root.uid).toBe(trace.uid);
      expect(childOf(root, 'HTTPRoute').events).toEqual([]);
    });

    it('omits reason and message on nodes that are not failing', () => {
      const { root } = rollupFixture('healthy.json');

      expect(root).not.toHaveProperty('reason');
      expect(root).not.toHaveProperty('message');
      expect(root.children.every((child) => !('reason' in child))).toBe(true);
    });
  });

  describe('nine-state rollup', () => {
    const AT = Date.parse('2026-12-10T13:15:54Z');
    const READY = [condition('Ready', 'True'), condition('Synced', 'True', 'ReconcileSuccess')];

    /** The `apiVersion` of each kind these tests compose, by kind. */
    const API_VERSIONS: Record<string, string> = {
      App: 'platform.example.io/v1alpha1',
      Bucket: 'example.io/v1beta1',
      Deployment: 'apps/v1',
      Network: 'platform.example.io/v1alpha1',
    };

    /** The `spec.crossplane.resourceRefs` to the given kinds, all named `demo-app`. */
    function refsTo(...kinds: string[]): NonNullable<K8sObject['spec']> {
      return { crossplane: { resourceRefs: kinds.map((kind) => ({ apiVersion: API_VERSIONS[kind] ?? 'v1', kind, name: 'demo-app' })) } };
    }

    /** A composite that references the given kinds, all named `demo-app`. */
    function compositeWith(conditions: K8sCondition[] | undefined, ...kinds: string[]): K8sObject {
      return object(API_VERSIONS.App, 'App', conditions, { spec: refsTo(...kinds) });
    }

    /** A composite still being created: `Ready=False` with reason `Creating` since `AT`. */
    function creatingApp(extra: Partial<K8sObject> = {}): K8sObject {
      return object('platform.example.io/v1alpha1', 'App', [
        { ...condition('Ready', 'False', 'Creating', 'Unready resources: deployment'), lastTransitionTime: new Date(AT).toISOString() },
        condition('Synced', 'True', 'ReconcileSuccess'),
      ], extra);
    }

    /** The same composite, paused through the annotation Crossplane reads. */
    function pausedCreatingApp(refs: string[]): K8sObject {
      return creatingApp({
        metadata: { name: 'demo-app', namespace: 'demo', annotations: { 'crossplane.io/paused': 'true' } },
        spec: refsTo(...refs),
      });
    }

    it('is Ready at the root of healthy.json, with the conditionless children Unknown and no root cause', () => {
      const { root } = rollupFixture('healthy.json');

      expect(root.nodeStatus).toBe('Ready');
      expect(root.ownNodeStatus).toBe('Ready');
      expect(root.stale).toBe(false);
      expect(root).not.toHaveProperty('rootCause');
      expect(root.children.map((child) => [child.kind, child.ownNodeStatus, child.nodeStatus])).toEqual([
        ['Deployment', 'Ready', 'Ready'],
        ['HTTPRoute', 'Unknown', 'Unknown'],
        ['ServiceAccount', 'Unknown', 'Unknown'],
        ['Service', 'Unknown', 'Unknown'],
      ]);
      expect(root.children.every((child) => !('rootCause' in child))).toBe(true);
    });

    it('blames the failing Deployment of failing-managed.json', () => {
      const { root } = rollupFixture('failing-managed.json');

      expect(root.nodeStatus).toBe('Failing');
      // The composite itself only says that it is still creating its resources.
      expect(root.ownNodeStatus).toBe('Progressing');
      expect(root.rootCause).toEqual({
        nodeId: DEPLOYMENT_ID,
        kind: 'Deployment',
        name: 'demo-app',
        namespace: 'demo',
        nodeStatus: 'Failing',
        status: 'failing',
        reason: 'Failed',
        message: 'Failed to pull image "ghcr.io/example/demo-app:v9.9.9": not found',
        path: [ROOT_ID, DEPLOYMENT_ID],
      });
      expect(childOf(root, 'Deployment').rootCause).toMatchObject({ nodeId: DEPLOYMENT_ID, path: [ROOT_ID, DEPLOYMENT_ID] });
    });

    it('blames the missing HTTPRoute of missing-ref.json', () => {
      const { root } = rollupFixture('missing-ref.json');

      expect(root.nodeStatus).toBe('Missing');
      expect(root.rootCause).toMatchObject({
        nodeId: HTTPROUTE_ID,
        kind: 'HTTPRoute',
        nodeStatus: 'Missing',
        status: 'missing',
        reason: 'NotFound',
        path: [ROOT_ID, HTTPROUTE_ID],
      });
    });

    it('keeps a Ready parent Ready above children that are merely Unknown', () => {
      const app = compositeWith(READY, 'Deployment', 'Service');
      const deployment = object('apps/v1', 'Deployment', [condition('Available', 'True')]);
      const { root } = rollup(buildTrace(app, [deployment, object('v1', 'Service')]));

      expect(root.children.map((child) => child.nodeStatus)).toEqual(['Ready', 'Unknown']);
      expect(root.nodeStatus).toBe('Ready');
      expect(root).not.toHaveProperty('rootCause');
    });

    it('is Unknown for a root whose whole subtree is Unknown, without a root cause', () => {
      const { root } = rollup(buildTrace(compositeWith(undefined, 'Service'), [object('v1', 'Service')]));

      expect(root.ownNodeStatus).toBe('Unknown');
      expect(root.nodeStatus).toBe('Unknown');
      expect(root.stale).toBe(false);
      expect(root).not.toHaveProperty('rootCause');
    });

    it('is Progressing, without a root cause, while the composite creates its resources', () => {
      const { root } = rollup(buildTrace(creatingApp(), []));

      expect(root.nodeStatus).toBe('Progressing');
      expect(root).not.toHaveProperty('rootCause');
    });

    it('is Stuck, and its own root cause, once the composite has been creating its resources for longer than the threshold', () => {
      const trace = buildTrace(creatingApp(), []);
      const stuck = rollup(trace, { now: AT + 600_000 + 1 }).root;

      expect(stuck.ownNodeStatus).toBe('Stuck');
      expect(stuck.nodeStatus).toBe('Stuck');
      expect(stuck.rootCause).toMatchObject({ nodeId: ROOT_ID, nodeStatus: 'Stuck', status: 'failing', reason: 'Creating', path: [ROOT_ID] });
      // At the threshold exactly, and a millisecond under it, the node is still Progressing.
      expect(rollup(trace, { now: AT + 600_000 }).root.nodeStatus).toBe('Progressing');
      expect(rollup(trace, { now: AT + 599_999 }).root.nodeStatus).toBe('Progressing');
    });

    it('takes the stuck threshold from the options', () => {
      const trace = buildTrace(creatingApp(), []);

      expect(rollup(trace, { now: AT + 300_000 }).root.nodeStatus).toBe('Progressing');
      expect(rollup(trace, { now: AT + 300_000, thresholdMs: 60_000 }).root.nodeStatus).toBe('Stuck');
    });

    it('is Paused for a paused composite, without a root cause', () => {
      const { root } = rollup(buildTrace(pausedCreatingApp([]), []));

      expect(root.ownNodeStatus).toBe('Paused');
      expect(root.nodeStatus).toBe('Paused');
      expect(root).not.toHaveProperty('rootCause');
    });

    it('still blames a failing child under a paused composite', () => {
      const deployment = object('apps/v1', 'Deployment', [condition('Available', 'False', 'MinimumReplicasUnavailable')]);
      const { root } = rollup(buildTrace(pausedCreatingApp(['Deployment']), [deployment]));

      expect(root.ownNodeStatus).toBe('Paused');
      expect(root.nodeStatus).toBe('Failing');
      expect(root.rootCause).toMatchObject({ nodeId: DEPLOYMENT_ID, nodeStatus: 'Failing' });
    });

    it('is Deleting for a composite with a deletionTimestamp, shown as failing', () => {
      const deleting = { ...object('platform.example.io/v1alpha1', 'App', READY), metadata: { name: 'demo-app', namespace: 'demo', deletionTimestamp: '2026-12-10T14:00:00Z' } } as K8sObject;
      const { root } = rollup(buildTrace(deleting, []));

      expect(root.ownNodeStatus).toBe('Deleting');
      expect(root.nodeStatus).toBe('Deleting');
      expect(root.rootCause).toMatchObject({ nodeId: ROOT_ID, nodeStatus: 'Deleting', status: 'failing', reason: 'Deleting', path: [ROOT_ID] });
    });

    it('is Forbidden for a composed resource the user may not read, shown as not-readable', () => {
      const { root } = rollupFixture('missing-ref.json', new Set([HTTPROUTE_ID]));
      const route = childOf(root, 'HTTPRoute');

      expect(route.ownNodeStatus).toBe('Forbidden');
      expect(route.nodeStatus).toBe('Forbidden');
      expect(root.nodeStatus).toBe('Forbidden');
      expect(root.rootCause).toMatchObject({ nodeId: HTTPROUTE_ID, nodeStatus: 'Forbidden', status: 'not-readable', reason: 'Forbidden' });
    });

    it('is Unknown, with the error text and no root cause, for a composed resource the API could not serve', () => {
      const { root } = rollup({
        id: nodeId('v1', 'Namespace', '', 'reader'),
        apiVersion: 'v1',
        kind: 'Namespace',
        name: 'reader',
        namespace: '',
        presence: 'not-readable',
        fetchError: { code: 500, message: 'internal server error' },
        events: [],
        children: [],
      });

      expect(root.ownNodeStatus).toBe('Unknown');
      expect(root.nodeStatus).toBe('Unknown');
      expect(root.rootCause).toBeUndefined();
    });

    it('marks a node stale, without changing its status, when its status describes an older generation', () => {
      // Generation 3 of the Deployment, reported by a condition that observed generation 2.
      const deployment = object('apps/v1', 'Deployment', [
        { type: 'Available', status: 'True', observedGeneration: 2 },
        { type: 'Progressing', status: 'True', observedGeneration: 3 },
      ], { metadata: { name: 'demo-app', namespace: 'demo', generation: 3 } });
      const { root } = rollup(buildTrace(compositeWith(READY, 'Deployment'), [deployment]));

      expect(childOf(root, 'Deployment')).toMatchObject({ ownNodeStatus: 'Ready', nodeStatus: 'Ready', stale: true });
      expect(root).not.toHaveProperty('rootCause');
    });

    it('marks every node above a stale one stale too', () => {
      const deployment = object('apps/v1', 'Deployment', [{ type: 'Available', status: 'True', observedGeneration: 1 }], {
        metadata: { name: 'demo-app', namespace: 'demo', generation: 2 },
      });
      const { root } = rollup(buildTrace(compositeWith(READY, 'Deployment'), [deployment]));

      expect(root.stale).toBe(true);
      expect(root.nodeStatus).toBe('Ready');
    });

    it('is not stale without a generation, as in the fixtures, or when the condition observed the current one', () => {
      const current = object('apps/v1', 'Deployment', [{ type: 'Available', status: 'True', observedGeneration: 2 }], {
        metadata: { name: 'demo-app', namespace: 'demo', generation: 2 },
      });
      const { root } = rollup(buildTrace(compositeWith(READY, 'Deployment'), [current]));

      expect(childOf(root, 'Deployment').stale).toBe(false);
      expect(root.stale).toBe(false);
    });

    describe('root cause', () => {
      const NETWORK_ID = nodeId('platform.example.io/v1alpha1', 'Network', 'demo', 'demo-app');
      const BUCKET_ID = nodeId('example.io/v1beta1', 'Bucket', 'demo', 'demo-app');
      const CONFIGMAP_ID = nodeId('v1', 'ConfigMap', 'demo', 'demo-app');
      const SECRET_ID = nodeId('v1', 'Secret', 'demo', 'demo-app');

      /** A composite with a failing `Network` above a missing `Bucket`, next to a missing `ConfigMap`. */
      function nested(): TraceNode {
        const app = compositeWith(READY, 'Network', 'ConfigMap');
        const network = object(API_VERSIONS.Network, 'Network', [condition('Ready', 'False', 'UnreadyResources', 'unready')], {
          spec: refsTo('Bucket'),
        });
        return buildTrace(app, [network]);
      }

      it('is the deepest node in the worst state, not the first unhealthy one', () => {
        const { root } = rollup(nested());
        const network = childOf(root, 'Network');
        const configMap = childOf(root, 'ConfigMap');

        // Missing is worse than Failing, so the deepest Missing node is the cause.
        expect(network.ownNodeStatus).toBe('Failing');
        expect(network.nodeStatus).toBe('Missing');
        expect(network.rootCause).toMatchObject({ nodeId: BUCKET_ID, nodeStatus: 'Missing', path: [ROOT_ID, NETWORK_ID, BUCKET_ID] });
        expect(configMap.rootCause).toMatchObject({ nodeId: CONFIGMAP_ID, path: [ROOT_ID, CONFIGMAP_ID] });
        expect(root.rootCause).toMatchObject({ nodeId: BUCKET_ID, kind: 'Bucket', nodeStatus: 'Missing', status: 'missing', reason: 'NotFound', path: [ROOT_ID, NETWORK_ID, BUCKET_ID] });
      });

      it('is the first in child order when two nodes are in the worst state at the same depth', () => {
        const { root } = rollup(buildTrace(compositeWith(READY, 'ConfigMap', 'Secret'), []));

        expect(root.rootCause).toMatchObject({ nodeId: CONFIGMAP_ID, path: [ROOT_ID, CONFIGMAP_ID] });
        expect(root.rootCause?.path).not.toContain(SECRET_ID);
      });

      it('is the node itself when it is in the worst state and nothing below it is', () => {
        const failing = [condition('Ready', 'False', 'UnreadyResources', 'unready'), condition('Synced', 'True')];
        const deployment = object(API_VERSIONS.Deployment, 'Deployment', [condition('Available', 'True')]);
        const { root } = rollup(buildTrace(compositeWith(failing, 'Deployment'), [deployment]));

        expect(childOf(root, 'Deployment').nodeStatus).toBe('Ready');
        expect(root.nodeStatus).toBe('Failing');
        expect(root.rootCause).toMatchObject({ nodeId: ROOT_ID, nodeStatus: 'Failing', reason: 'UnreadyResources', path: [ROOT_ID] });
      });
    });
  });

  describe('purity', () => {
    it('does not mutate its argument', () => {
      const fixture = loadFixture('failing-managed.json');
      const trace = buildTrace(fixture.objects[0], fixture.objects, fixture.events);
      const snapshot = JSON.stringify(trace);

      rollup(trace);

      expect(JSON.stringify(trace)).toBe(snapshot);
    });
  });
});

describe('statusSeverity', () => {
  it('ranks not-readable above missing, failing, unknown and ready', () => {
    expect(statusSeverity('not-readable')).toBeGreaterThan(statusSeverity('missing'));
    expect(statusSeverity('missing')).toBeGreaterThan(statusSeverity('failing'));
    expect(statusSeverity('failing')).toBeGreaterThan(statusSeverity('unknown'));
    expect(statusSeverity('unknown')).toBeGreaterThan(statusSeverity('ready'));
  });

  it('sorts the unhealthiest composite resource first', () => {
    const statuses: NodeStatus[] = ['ready', 'failing', 'unknown', 'not-readable', 'missing'];
    const sorted = [...statuses].sort((a, b) => statusSeverity(b) - statusSeverity(a));

    expect(sorted).toEqual(['not-readable', 'missing', 'failing', 'unknown', 'ready']);
  });
});

describe('isFailingStatus', () => {
  it('is true for failing, missing and not-readable only', () => {
    expect(isFailingStatus('failing')).toBe(true);
    expect(isFailingStatus('missing')).toBe(true);
    expect(isFailingStatus('not-readable')).toBe(true);
    expect(isFailingStatus('unknown')).toBe(false);
    expect(isFailingStatus('ready')).toBe(false);
  });
});

describe('nodeHealth', () => {
  it('groups the unhealthy statuses together', () => {
    expect(nodeHealth('failing')).toBe('unhealthy');
    expect(nodeHealth('missing')).toBe('unhealthy');
    expect(nodeHealth('not-readable')).toBe('unhealthy');
    expect(nodeHealth('unknown')).toBe('unknown');
    expect(nodeHealth('ready')).toBe('healthy');
  });
});
