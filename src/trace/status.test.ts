import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { buildTrace, nodeId } from './build';
import {
  DEFAULT_STUCK_THRESHOLD_MS,
  isCalloutStatus,
  status,
  statusRank,
  worstStatus,
  type NodeStatus,
} from './status';
import type { K8sCondition, K8sEvent, K8sObject, TraceNode } from './types';

const FIXTURES_DIR = new URL('../../fixtures/', import.meta.url);

interface Fixture {
  description: string;
  objects: K8sObject[];
  events: K8sEvent[];
}

function loadFixture(file: string): Fixture {
  return JSON.parse(readFileSync(new URL(file, FIXTURES_DIR), 'utf8')) as Fixture;
}

/** The injected clock: Tuesday, 15 December 2026, noon UTC. */
const NOW = Date.parse('2026-12-15T12:00:00Z');
/** Ten minutes before `NOW`. */
const TEN_MINUTES = DEFAULT_STUCK_THRESHOLD_MS;

/** An ISO timestamp `ms` before `NOW`. */
function ago(ms: number): string {
  return new Date(NOW - ms).toISOString();
}

function condition(type: string, changes: Partial<K8sCondition> = {}): K8sCondition {
  return { type, status: 'True', lastTransitionTime: ago(60_000), ...changes };
}

function synced(changes: Partial<K8sCondition> = {}): K8sCondition {
  return condition('Synced', { reason: 'ReconcileSuccess', ...changes });
}

function ready(changes: Partial<K8sCondition> = {}): K8sCondition {
  return condition('Ready', { reason: 'Available', ...changes });
}

function warning(message: string, changes: Partial<K8sEvent> = {}): K8sEvent {
  return {
    apiVersion: 'v1',
    kind: 'Event',
    metadata: { name: 'demo-app-warning', namespace: 'demo' },
    involvedObject: { kind: 'App', name: 'demo-app', namespace: 'demo' },
    type: 'Warning',
    reason: 'Failed',
    message,
    lastTimestamp: ago(30_000),
    ...changes,
  };
}

/** A composite named `demo-app` in namespace `demo` with the given conditions. */
function app(conditions: K8sCondition[], changes: Partial<K8sObject> = {}): K8sObject {
  return {
    apiVersion: 'platform.example.io/v1alpha1',
    kind: 'App',
    metadata: { name: 'demo-app', namespace: 'demo', uid: 'app-uid', generation: 4, creationTimestamp: ago(3_600_000) },
    status: { conditions },
    ...changes,
  };
}

/** A present node for `object`, with `events` about it. */
function present(object: K8sObject, events: K8sEvent[] = []): TraceNode {
  return {
    id: nodeId(object.apiVersion, object.kind, object.metadata.namespace ?? '', object.metadata.name),
    apiVersion: object.apiVersion,
    kind: object.kind,
    name: object.metadata.name,
    namespace: object.metadata.namespace ?? '',
    uid: object.metadata.uid,
    presence: 'present',
    object,
    events,
    children: [],
  };
}

/** An absent node: `missing`, or `not-readable` with the given API error. */
function absent(presence: 'missing' | 'not-readable', fetchError?: TraceNode['fetchError']): TraceNode {
  return {
    id: nodeId('v1', 'ConfigMap', 'demo-db', 'demo-app'),
    apiVersion: 'v1',
    kind: 'ConfigMap',
    name: 'demo-app',
    namespace: 'demo-db',
    presence,
    ...(fetchError === undefined ? {} : { fetchError }),
    events: [],
    children: [],
  };
}

/** A `Deployment` with the conditions of the `failing-managed` fixture, by default. */
function deployment(conditions: K8sCondition[]): K8sObject {
  return {
    apiVersion: 'apps/v1',
    kind: 'Deployment',
    metadata: { name: 'demo-app', namespace: 'demo', uid: 'deployment-uid', generation: 1 },
    status: { conditions },
  };
}

describe('status', () => {
  describe('row 1: Missing', () => {
    it('is Missing for a reference whose object the API returned 404 for', () => {
      const result = status(absent('missing'), NOW);

      expect(result).toEqual({
        status: 'Missing',
        stale: false,
        reason: 'NotFound',
        message: 'v1 ConfigMap "demo-app" in namespace "demo-db" was not found in the cluster.',
      });
    });

    it('names a cluster-scoped object as such', () => {
      const node = { ...absent('missing'), namespace: '' };

      expect(status(node, NOW).message).toBe('v1 ConfigMap "demo-app" (cluster-scoped) was not found in the cluster.');
    });
  });

  describe('row 2: Forbidden, and other API errors as Unknown', () => {
    it.each([
      ['no API error, as buildTrace marks an RBAC-unreadable reference', undefined],
      ['an HTTP 403', { code: 403, message: 'configmaps is forbidden: User cannot get resource' }],
    ])('is Forbidden for a not-readable reference with %s', (_case, fetchError) => {
      const result = status(absent('not-readable', fetchError), NOW);

      expect(result.status).toBe('Forbidden');
      expect(result.stale).toBe(false);
      expect(result.reason).toBe('Forbidden');
      expect(result.message).toContain('(RBAC)');
    });

    it.each([
      ['an HTTP 500', { code: 500, message: 'Internal Server Error: etcdserver: request timed out' }],
      ['a kind the API server does not serve', { message: 'the server could not find the requested resource' }],
    ])('is Unknown with the error text, not Forbidden, for a not-readable reference with %s', (_case, fetchError) => {
      const result = status(absent('not-readable', fetchError), NOW);

      expect(result).toEqual({ status: 'Unknown', stale: false, message: fetchError?.message });
    });
  });

  describe('row 3: Paused', () => {
    const pausedByAnnotation = app([synced(), ready()], {
      metadata: { name: 'demo-app', namespace: 'demo', annotations: { 'crossplane.io/paused': 'true' } },
    });

    it('is Paused for the crossplane.io/paused annotation', () => {
      const result = status(present(pausedByAnnotation), NOW);

      expect(result).toEqual({
        status: 'Paused',
        stale: false,
        reason: 'ReconcilePaused',
        message: 'Reconciliation is paused by the "crossplane.io/paused" annotation.',
      });
    });

    it('is Paused for a Synced condition with reason ReconcilePaused, and keeps the condition words', () => {
      const result = status(
        present(app([synced({ status: 'False', reason: 'ReconcilePaused', message: 'Reconciliation is paused' })])),
        NOW
      );

      expect(result).toEqual({ status: 'Paused', stale: false, reason: 'ReconcilePaused', message: 'Reconciliation is paused' });
    });

    it('is Paused for a managed resource with empty spec.managementPolicies', () => {
      const object = app([synced(), ready()], {
        kind: 'Bucket',
        spec: { crossplane: {}, managementPolicies: [] },
      });
      const result = status(present(object), NOW);

      expect(result.status).toBe('Paused');
      expect(result.reason).toBe('EmptyManagementPolicies');
    });

    it.each([
      ['the annotation is "false"', app([], { metadata: { name: 'demo-app', namespace: 'demo', annotations: { 'crossplane.io/paused': 'false' } } })],
      ['managementPolicies names a policy', app([synced(), ready()], { kind: 'Bucket', spec: { managementPolicies: ['ObserveOnly'] } })],
      ['managementPolicies is absent', app([synced(), ready()], { kind: 'Bucket', spec: {} })],
    ])('is not Paused when %s', (_case, object) => {
      expect(status(present(object), NOW).status).not.toBe('Paused');
    });

    it('wins over Failing and Deleting: the pause explains them', () => {
      const deleting = app([synced({ status: 'False', reason: 'ReconcileError', message: 'boom' })], {
        metadata: {
          name: 'demo-app',
          namespace: 'demo',
          annotations: { 'crossplane.io/paused': 'true' },
          deletionTimestamp: ago(1_000),
        },
      });

      expect(status(present(deleting), NOW).status).toBe('Paused');
    });
  });

  describe('row 4: Deleting', () => {
    it('is Deleting once metadata.deletionTimestamp is set, whatever the conditions say', () => {
      const object = app([ready({ status: 'False', reason: 'Creating' })], {
        metadata: { name: 'demo-app', namespace: 'demo', uid: 'app-uid', deletionTimestamp: ago(1_000) },
      });
      const result = status(present(object), NOW);

      expect(result).toEqual({
        status: 'Deleting',
        stale: false,
        reason: 'Deleting',
        message: 'platform.example.io/v1alpha1 App "demo-app" in namespace "demo" is being deleted.',
      });
    });

    it('is not Deleting without a deletionTimestamp', () => {
      expect(status(present(app([synced(), ready()])), NOW).status).toBe('Ready');
    });
  });

  describe('row 5: Failing', () => {
    it.each([
      ['Synced=False', app([synced({ status: 'False', reason: 'ReconcileError', message: 'update failed' }), ready()])],
      [
        'Ready=False for a reason other than Creating',
        app([synced(), ready({ status: 'False', reason: 'UnreadyResources', message: 'Unready resources: deployment' })]),
      ],
      ['Responsive=False', app([synced(), ready(), condition('Responsive', { status: 'False', reason: 'Unhealthy' })])],
    ])('is Failing for %s, with the condition words', (_case, object) => {
      const result = status(present(object), NOW);

      expect(result.status).toBe('Failing');
      expect(result.stale).toBe(false);
    });

    it('prefers the Synced condition over the Ready one', () => {
      const result = status(
        present(
          app([
            synced({ status: 'False', reason: 'ReconcileError', message: 'update failed' }),
            ready({ status: 'False', reason: 'UnreadyResources', message: 'Unready resources: deployment' }),
          ])
        ),
        NOW
      );

      expect(result).toMatchObject({ status: 'Failing', reason: 'ReconcileError', message: 'update failed' });
    });

    it('is not Failing for Responsive=False with reason WatchCircuitOpen: that is transient', () => {
      const result = status(
        present(app([synced(), ready({ status: 'True' }), condition('Responsive', { status: 'False', reason: 'WatchCircuitOpen' })])),
        NOW
      );

      expect(result.status).toBe('Ready');
    });

    it('is Failing for a Warning event newer than the last Ready transition', () => {
      const object = app([synced(), ready({ lastTransitionTime: ago(TEN_MINUTES) })]);
      const event = warning('Failed to pull image "ghcr.io/example/demo-app:v9.9.9": not found', {
        lastTimestamp: ago(5_000),
      });
      const result = status(present(object, [event]), NOW);

      expect(result).toEqual({
        status: 'Failing',
        stale: false,
        reason: 'Failed',
        message: 'Failed to pull image "ghcr.io/example/demo-app:v9.9.9": not found',
      });
    });

    it('is not Failing for a Warning event older than the last Ready transition', () => {
      const object = app([synced(), ready({ lastTransitionTime: ago(1_000) })]);
      const events = [warning('old news', { lastTimestamp: ago(TEN_MINUTES) })];

      expect(status(present(object, events), NOW).status).toBe('Ready');
    });

    it('is Failing for any Warning event when there is no Ready transition to compare with', () => {
      const node = present(deployment([]), [warning('Failed to pull image', { lastTimestamp: undefined })]);

      expect(status(node, NOW)).toEqual({ status: 'Failing', stale: false, reason: 'Failed', message: 'Failed to pull image' });
    });

    it('takes a newer Warning event words over the failing condition, unless the condition already says the same', () => {
      const failing = app([ready({ status: 'False', reason: 'UnreadyResources', message: 'Unready resources: deployment' })]);
      const event = warning('Failed to pull image "demo": not found');

      expect(status(present(failing, [event]), NOW)).toMatchObject({
        status: 'Failing',
        reason: 'Failed',
        message: 'Failed to pull image "demo": not found',
      });
      expect(
        status(
          present(
            app([ready({ status: 'False', reason: 'Failed', message: 'Failed to pull image "demo": not found' })]),
            [event]
          ),
          NOW
        )
      ).toMatchObject({ status: 'Failing', reason: 'Failed', message: 'Failed to pull image "demo": not found' });
    });

    it('is not Failing for a Normal event', () => {
      const object = app([synced(), ready({ lastTransitionTime: ago(TEN_MINUTES) })]);
      const events = [warning('Scheduled', { type: 'Normal', lastTimestamp: ago(5_000) })];

      expect(status(present(object, events), NOW).status).toBe('Ready');
    });
  });

  describe('rows 6 and 7: Stuck and Progressing', () => {
    describe('Ready=False with reason Creating', () => {
      const creating = app([
        synced(),
        ready({ status: 'False', reason: 'Creating', message: 'Unready resources: deployment' }),
      ]);
      /** The composite with its Ready condition Creating since `since`. */
      const creatingSince = (since: string): K8sObject => ({
        ...creating,
        status: {
          conditions: [
            synced(),
            ready({ status: 'False', reason: 'Creating', message: 'Unready resources: deployment', lastTransitionTime: since }),
          ],
        },
      });

      it('is Progressing when the elapsed time is below the threshold', () => {
        expect(status(present(creatingSince(ago(5 * 60_000))), NOW)).toEqual({
          status: 'Progressing',
          stale: false,
          reason: 'Creating',
          message: 'Unready resources: deployment',
        });
      });

      it('is Progressing when the elapsed time is exactly the threshold', () => {
        expect(status(present(creatingSince(ago(TEN_MINUTES))), NOW).status).toBe('Progressing');
      });

      it('is Stuck when the elapsed time is above the threshold', () => {
        expect(status(present(creatingSince(ago(TEN_MINUTES + 1))), NOW)).toEqual({
          status: 'Stuck',
          stale: false,
          reason: 'Creating',
          message: 'Unready resources: deployment',
        });
      });

      it('measures the elapsed time from creationTimestamp when the condition has no lastTransitionTime', () => {
        const object = app([ready({ status: 'False', reason: 'Creating', lastTransitionTime: undefined })], {
          metadata: { name: 'demo-app', namespace: 'demo', creationTimestamp: ago(TEN_MINUTES + 1) },
        });

        expect(status(present(object), NOW).status).toBe('Stuck');
      });

      it('is Progressing when nothing says when the condition last changed', () => {
        const object = app([ready({ status: 'False', reason: 'Creating', lastTransitionTime: undefined })], {
          metadata: { name: 'demo-app', namespace: 'demo' },
        });

        expect(status(present(object), NOW).status).toBe('Progressing');
      });

      it('uses the threshold it is given', () => {
        expect(status(present(creatingSince(ago(5 * 60_000))), NOW, 60_000).status).toBe('Stuck');
        expect(status(present(creatingSince(ago(5 * 60_000))), NOW, TEN_MINUTES).status).toBe('Progressing');
      });

      it('is Progressing for a lastTransitionTime in the future, which a clock skew explains', () => {
        expect(status(present(creatingSince(ago(-1))), NOW).status).toBe('Progressing');
      });
    });

    describe('Ready absent while Synced=True', () => {
      it('is Progressing within the threshold, measured from the Synced transition', () => {
        expect(status(present(app([synced({ lastTransitionTime: ago(TEN_MINUTES) })])), NOW)).toEqual({
          status: 'Progressing',
          stale: false,
          reason: 'ReconcileSuccess',
        });
      });

      it('is Stuck past the threshold', () => {
        expect(status(present(app([synced({ lastTransitionTime: ago(TEN_MINUTES + 1) })])), NOW).status).toBe('Stuck');
      });

      it.each([
        ['Synced is False, which is Failing', app([synced({ status: 'False', reason: 'ReconcileError' })])],
        ['Synced is Unknown', app([synced({ status: 'Unknown', reason: 'Reconciling' })])],
        ['there is no Synced condition', app([condition('Responsive')])],
      ])('does not apply when %s', (_case, object) => {
        expect(status(present(object), NOW).status).not.toBe('Progressing');
        expect(status(present(object), NOW).status).not.toBe('Stuck');
      });
    });
  });

  describe('row 8: Ready', () => {
    it.each([
      ['Ready=True and Synced=True', app([synced(), ready()])],
      ['Ready=True on a kind without a Synced condition', app([ready()])],
      [
        'a Deployment with Available=True and Progressing=True',
        deployment([condition('Available'), condition('Progressing', { reason: 'NewReplicaSetAvailable' })]),
      ],
      ['a Deployment with Available=True only', deployment([condition('Available')])],
      ['an HTTPRoute with Accepted=True', { ...app([]), kind: 'HTTPRoute', status: { conditions: [condition('Accepted')] } }],
    ])('is Ready for %s', (_case, object) => {
      expect(status(present(object), NOW)).toEqual({ status: 'Ready', stale: false });
    });
  });

  describe('row 9: Unknown', () => {
    it('is Unknown, not Ready, for an object with no conditions at all', () => {
      expect(status(present(deployment([])), NOW)).toEqual({ status: 'Unknown', stale: false });
    });

    it('is Unknown, not Ready, for a Service, which never has conditions', () => {
      const service: K8sObject = { apiVersion: 'v1', kind: 'Service', metadata: { name: 'demo-app', namespace: 'demo' } };

      expect(status(present(service), NOW)).toEqual({ status: 'Unknown', stale: false });
    });

    it('is Unknown for Ready=True while Synced is not True on a Crossplane kind', () => {
      const object = app([ready(), synced({ status: 'Unknown', reason: 'Reconciling', message: 'still reconciling' })]);

      expect(status(present(object), NOW).status).toBe('Unknown');
    });

    it('is Unknown for Ready=Unknown, and shows the condition words', () => {
      const object = app([synced(), ready({ status: 'Unknown', reason: 'UnreadyResources', message: 'waiting' })]);

      expect(status(present(object), NOW)).toEqual({
        status: 'Unknown',
        stale: false,
        reason: 'UnreadyResources',
        message: 'waiting',
      });
    });

    it('is Unknown for a present node without an object', () => {
      const node: TraceNode = { ...present(app([synced(), ready()])), object: undefined };

      expect(status(node, NOW)).toEqual({ status: 'Unknown', stale: false });
    });
  });

  describe('non-Crossplane kinds', () => {
    it('is Failing for a Deployment with Available=False, whatever Progressing says', () => {
      const object = deployment([
        condition('Available', { status: 'False', reason: 'MinimumReplicasUnavailable', message: 'Deployment does not have minimum availability.' }),
        condition('Progressing', { status: 'True', reason: 'ReplicaSetUpdated' }),
      ]);

      expect(status(present(object), NOW)).toMatchObject({ status: 'Failing', reason: 'MinimumReplicasUnavailable' });
    });

    it('is Failing for a Deployment with Progressing=False', () => {
      const object = deployment([condition('Progressing', { status: 'False', reason: 'ProgressDeadlineExceeded' })]);

      expect(status(present(object), NOW)).toMatchObject({ status: 'Failing', reason: 'ProgressDeadlineExceeded' });
    });

    it.each([
      [ago(TEN_MINUTES), 'Progressing'],
      [ago(TEN_MINUTES + 1), 'Stuck'],
    ])('is Stuck or Progressing for a Deployment without Available whose Progressing is True since %s', (since, expected) => {
      const object = deployment([condition('Progressing', { status: 'True', reason: 'ReplicaSetUpdated', lastTransitionTime: since })]);

      expect(status(present(object), NOW).status).toBe(expected);
    });

    it('is Unknown for an HTTPRoute whose Accepted condition is Unknown', () => {
      const route: K8sObject = {
        apiVersion: 'gateway.networking.k8s.io/v1',
        kind: 'HTTPRoute',
        metadata: { name: 'demo-app', namespace: 'demo' },
        status: { conditions: [condition('Accepted', { status: 'Unknown', reason: 'Pending' })] },
      };

      expect(status(present(route), NOW)).toMatchObject({ status: 'Unknown', reason: 'Pending' });
    });
  });

  describe('stale', () => {
    const staleSynced = app([synced({ observedGeneration: 3 }), ready({ observedGeneration: 4 })]);

    it('is stale when a Synced condition observed a generation below the object', () => {
      const result = status(present(staleSynced), NOW);

      expect(result).toEqual({ status: 'Ready', stale: true });
    });

    it('keeps the computed status of a stale object', () => {
      const object = app([synced({ status: 'False', reason: 'ReconcileError', observedGeneration: 3 }), ready({ observedGeneration: 3 })]);

      expect(status(present(object), NOW)).toMatchObject({ status: 'Failing', stale: true, reason: 'ReconcileError' });
    });

    it('is stale when only the Ready condition observed a generation below the object', () => {
      expect(status(present(app([synced({ observedGeneration: 4 }), ready({ observedGeneration: 3 })])), NOW).stale).toBe(true);
    });

    it('is stale for an alias of Ready or Synced, such as a Deployment Available condition', () => {
      const object = deployment([condition('Available', { observedGeneration: 0 })]);

      expect(status(present(object), NOW).stale).toBe(true);
    });

    it.each([
      ['the conditions observed the current generation', app([synced({ observedGeneration: 4 }), ready({ observedGeneration: 4 })])],
      ['the conditions have no observedGeneration', app([synced(), ready()])],
      ['only another condition is behind', app([synced({ observedGeneration: 4 }), ready({ observedGeneration: 4 }), condition('Responsive', { observedGeneration: 1 })])],
      ['the object has no generation', app([synced({ observedGeneration: 1 })], { metadata: { name: 'demo-app', namespace: 'demo' } })],
      ['the object has no conditions', app([])],
    ])('is not stale when %s', (_case, object) => {
      expect(status(present(object), NOW).stale).toBe(false);
    });

    it('is not stale for a missing or forbidden object', () => {
      expect(status(absent('missing'), NOW).stale).toBe(false);
      expect(status(absent('not-readable'), NOW).stale).toBe(false);
    });
  });

  describe('fixtures', () => {
    /** Evaluates every node of the trace of a fixture, depth first. */
    function statuses(file: string): Array<[string, NodeStatus]> {
      const fixture = loadFixture(file);
      const root = fixture.objects[0];
      const trace = buildTrace(root, fixture.objects, fixture.events);
      const flatten = (node: TraceNode): TraceNode[] => [node, ...node.children.flatMap(flatten)];
      return flatten(trace).map((node) => [node.kind, status(node, NOW).status]);
    }

    it('evaluates healthy.json to a Ready composite over Ready, Unknown and Ready children', () => {
      expect(statuses('healthy.json')).toEqual([
        ['App', 'Ready'],
        ['Deployment', 'Ready'],
        ['HTTPRoute', 'Unknown'],
        ['ServiceAccount', 'Unknown'],
        ['Service', 'Unknown'],
      ]);
    });

    it('evaluates failing-managed.json to a Stuck composite, Creating for days, whose Deployment is Failing', () => {
      expect(statuses('failing-managed.json')).toEqual([
        ['App', 'Stuck'],
        ['Deployment', 'Failing'],
        ['HTTPRoute', 'Unknown'],
        ['ServiceAccount', 'Unknown'],
        ['Service', 'Unknown'],
      ]);
    });

    it('evaluates cluster-xr.json to a Progressing composite, as nothing says when its Ready condition last changed', () => {
      expect(statuses('cluster-xr.json')).toEqual([
        ['ClusterApp', 'Progressing'],
        ['Namespace', 'Unknown'],
        ['Deployment', 'Ready'],
        ['Service', 'Failing'],
        ['ConfigMap', 'Missing'],
      ]);
    });

    it('evaluates the missing reference of missing-ref.json as Missing', () => {
      const fixture = loadFixture('missing-ref.json');
      const root = fixture.objects[0];
      const trace = buildTrace(root, fixture.objects, fixture.events);

      expect(status(trace.children[1], NOW).status).toBe('Missing');
    });
  });

  describe('purity', () => {
    it('does not mutate its arguments', () => {
      const fixture = loadFixture('failing-managed.json');
      const snapshot = JSON.stringify(fixture);
      const events = fixture.events;
      const eventsSnapshot = JSON.stringify(events);
      const trace = buildTrace(fixture.objects[0], fixture.objects, events);
      const traceSnapshot = JSON.stringify(trace);
      const flatten = (node: TraceNode): TraceNode[] => [node, ...node.children.flatMap(flatten)];
      const unreadable = absent('not-readable', { code: 500, message: 'boom' });

      for (const node of [...flatten(trace), unreadable]) {
        status(node, NOW);
        status(node, NOW, 1_000);
      }

      expect(JSON.stringify(fixture)).toBe(snapshot);
      expect(JSON.stringify(events)).toBe(eventsSnapshot);
      expect(JSON.stringify(trace)).toBe(traceSnapshot);
    });
  });
});

describe('statusRank and worstStatus', () => {
  it('ranks the statuses worst first, lower being worse', () => {
    const worstFirst: NodeStatus[] = [
      'Missing',
      'Forbidden',
      'Failing',
      'Stuck',
      'Deleting',
      'Progressing',
      'Unknown',
      'Paused',
      'Ready',
    ];

    expect(worstFirst.map(statusRank)).toEqual(worstFirst.map((_s, index) => index));
    for (const worse of worstFirst) {
      for (const better of worstFirst.slice(worstFirst.indexOf(worse) + 1)) {
        expect(statusRank(worse), `${worse} is worse than ${better}`).toBeLessThan(statusRank(better));
      }
    }
  });

  it('rejects a status that is not one of the model', () => {
    expect(() => statusRank('not-readable' as NodeStatus)).toThrow('unknown status: not-readable');
  });

  it('returns the worst of the statuses', () => {
    expect(worstStatus('Ready')).toBe('Ready');
    expect(worstStatus('Ready', 'Progressing', 'Unknown')).toBe('Progressing');
    expect(worstStatus('Progressing', 'Failing', 'Stuck')).toBe('Failing');
    expect(worstStatus('Deleting', 'Missing', 'Forbidden')).toBe('Missing');
    expect(worstStatus('Paused', 'Ready')).toBe('Paused');
  });

  it('ranks a failing node as worse than a paused one, although Paused is evaluated first', () => {
    expect(statusRank('Failing')).toBeLessThan(statusRank('Paused'));
  });
});

describe('isCalloutStatus', () => {
  it.each([
    ['Missing', true],
    ['Forbidden', true],
    ['Deleting', true],
    ['Failing', true],
    ['Stuck', true],
    ['Progressing', false],
    ['Ready', false],
    ['Unknown', false],
    ['Paused', false],
  ] as const)('is %s for %s', (s, expected) => {
    expect(isCalloutStatus(s)).toBe(expected);
  });
});
