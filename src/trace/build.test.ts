import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildTrace, nodeId } from './build';
import type { K8sEvent, K8sObject, OwnerRef, TraceNode } from './types';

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
const CHILD_KINDS = ['Deployment', 'HTTPRoute', 'ServiceAccount', 'Service'];

function childIds(node: TraceNode): string[] {
  return node.children.map((child) => child.id);
}

function childOf(node: TraceNode, kind: string): TraceNode {
  const child = node.children.find((candidate) => candidate.kind === kind);
  if (!child) {
    throw new Error(`no ${kind} child under ${node.id}`);
  }
  return child;
}

/** Traces the composite (`App/demo-app`) of a fixture. */
function traceFixture(file: string, unreadableIds?: ReadonlySet<string>): TraceNode {
  const fixture = loadFixture(file);
  const root = fixture.objects.find((object) => object.kind === 'App');
  if (!root) {
    throw new Error(`${file} has no composite resource`);
  }
  return buildTrace(root, fixture.objects, fixture.events, unreadableIds);
}

function expectCompositesChildren(root: TraceNode, expected: Record<string, TraceNode['presence']>): void {
  expect(root.id).toBe(ROOT_ID);
  expect(root.kind).toBe('App');
  expect(root.name).toBe('demo-app');
  expect(root.namespace).toBe('demo');
  expect(root.presence).toBe('present');
  expect(root.object?.kind).toBe('App');

  expect(root.children.map((child) => child.kind)).toEqual(CHILD_KINDS);
  for (const kind of CHILD_KINDS) {
    expect(childOf(root, kind).presence, `${kind} presence`).toBe(expected[kind]);
  }
}

describe('buildTrace', () => {
  describe('fixtures/healthy.json', () => {
    it('gives App/demo-app four present children with no events', () => {
      const root = traceFixture('healthy.json');

      expectCompositesChildren(root, {
        Deployment: 'present',
        HTTPRoute: 'present',
        ServiceAccount: 'present',
        Service: 'present',
      });
      expect(childIds(root)).toEqual([
        nodeId('apps/v1', 'Deployment', 'demo', 'demo-app'),
        nodeId('gateway.networking.k8s.io/v1', 'HTTPRoute', 'demo', 'demo-app'),
        nodeId('v1', 'ServiceAccount', 'demo', 'demo-app'),
        nodeId('v1', 'Service', 'demo', 'demo-app'),
      ]);
      for (const child of root.children) {
        expect(child.object?.metadata.name).toBe('demo-app');
        expect(child.object?.metadata.namespace).toBe('demo');
        expect(child.events).toEqual([]);
        expect(child.children).toEqual([]);
      }
      expect(root.events).toEqual([]);
    });
  });

  describe('fixtures/failing-managed.json', () => {
    it('gives App/demo-app four present children', () => {
      const root = traceFixture('failing-managed.json');

      expectCompositesChildren(root, {
        Deployment: 'present',
        HTTPRoute: 'present',
        ServiceAccount: 'present',
        Service: 'present',
      });
    });

    it('attaches the image pull Warning event to the Deployment child only', () => {
      const root = traceFixture('failing-managed.json');
      const deployment = childOf(root, 'Deployment');

      expect(deployment.events).toHaveLength(1);
      expect(deployment.events[0]).toMatchObject({
        type: 'Warning',
        reason: 'Failed',
        message: 'Failed to pull image "ghcr.io/example/demo-app:v9.9.9": not found',
      });
      expect(deployment.events[0].involvedObject.uid).toBe(deployment.uid);
      expect(root.events).toEqual([]);
      for (const child of root.children.filter((candidate) => candidate.kind !== 'Deployment')) {
        expect(child.events).toEqual([]);
      }
    });
  });

  describe('fixtures/missing-ref.json', () => {
    const HTTPROUTE_ID = nodeId('gateway.networking.k8s.io/v1', 'HTTPRoute', 'demo', 'demo-app');

    it('keeps the absent HTTPRoute as a missing child next to three present ones', () => {
      const root = traceFixture('missing-ref.json');

      expectCompositesChildren(root, {
        Deployment: 'present',
        HTTPRoute: 'missing',
        ServiceAccount: 'present',
        Service: 'present',
      });
      const route = childOf(root, 'HTTPRoute');
      expect(route.id).toBe(HTTPROUTE_ID);
      expect(route.name).toBe('demo-app');
      expect(route.namespace).toBe('demo');
      expect(route.object).toBeUndefined();
      expect(route.uid).toBeUndefined();
      expect(route.children).toEqual([]);
    });

    it('marks an absent reference as not-readable when its id is in unreadableIds', () => {
      const root = traceFixture('missing-ref.json', new Set([HTTPROUTE_ID]));

      expect(childOf(root, 'HTTPRoute').presence).toBe('not-readable');
      expect(childOf(root, 'HTTPRoute').object).toBeUndefined();
      expect(childOf(root, 'Deployment').presence).toBe('present');
    });

    it('leaves a readable object present even when its id is in unreadableIds', () => {
      const deploymentId = nodeId('apps/v1', 'Deployment', 'demo', 'demo-app');
      const root = traceFixture('missing-ref.json', new Set([deploymentId]));

      expect(childOf(root, 'Deployment').presence).toBe('present');
      expect(childOf(root, 'Deployment').object?.kind).toBe('Deployment');
    });
  });

  describe('fixtures/cluster-xr.json', () => {
    const ROOT_ID = nodeId('platform.example.io/v1alpha1', 'ClusterApp', '', 'demo-app');

    /** Traces the Cluster composite (`ClusterApp/demo-app`) of the fixture. */
    function traceClusterFixture(unreadableIds?: ReadonlySet<string>): TraceNode {
      const fixture = loadFixture('cluster-xr.json');
      const root = fixture.objects.find((object) => object.kind === 'ClusterApp');
      if (!root) {
        throw new Error('cluster-xr.json has no ClusterApp composite resource');
      }
      return buildTrace(root, fixture.objects, fixture.events, unreadableIds);
    }

    it('builds the tree of a cluster-scoped composite, resolving each composed resource in the namespace of its reference', () => {
      const root = traceClusterFixture();

      expect(root.id).toBe(ROOT_ID);
      expect(root.namespace).toBe('');
      expect(root.presence).toBe('present');
      expect(root.children.map((child) => [child.id, child.presence])).toEqual([
        [nodeId('v1', 'Namespace', '', 'demo'), 'present'],
        [nodeId('apps/v1', 'Deployment', 'demo', 'demo-app'), 'present'],
        [nodeId('v1', 'Service', 'demo', 'demo-app'), 'present'],
        [nodeId('v1', 'ConfigMap', 'demo-db', 'demo-app'), 'missing'],
      ]);
    });

    it('reads a reference without a namespace as cluster-scoped, and does not match a same-named object in another namespace', () => {
      const root = traceClusterFixture();
      const namespaceNode = childOf(root, 'Namespace');

      expect(namespaceNode.namespace).toBe('');
      expect(namespaceNode.object?.metadata.namespace).toBeUndefined();
      // The object set holds a ConfigMap "demo-app" in namespace "other"; the reference names "demo-db".
      const configMap = childOf(root, 'ConfigMap');
      expect(configMap.namespace).toBe('demo-db');
      expect(configMap.object).toBeUndefined();
      expect(root.children.filter((child) => child.namespace === 'other')).toEqual([]);
    });

    it('attaches the events of a composed resource in the namespace of its reference', () => {
      const root = traceClusterFixture();

      expect(childOf(root, 'Service').events.map((event) => event.reason)).toEqual(['EndpointsNotFound']);
      expect(root.events).toEqual([]);
      expect(childOf(root, 'Deployment').events).toEqual([]);
    });

    it('marks an absent reference as not-readable when its id, in the namespace of the reference, is in unreadableIds', () => {
      const root = traceClusterFixture(new Set([nodeId('v1', 'ConfigMap', 'demo-db', 'demo-app')]));

      expect(childOf(root, 'ConfigMap').presence).toBe('not-readable');
      // The same name in the composite's (empty) namespace or in another one is a different resource.
      expect(traceClusterFixture(new Set([nodeId('v1', 'ConfigMap', '', 'demo-app')])).children[3].presence).toBe('missing');
    });

    it('does not mutate its arguments', () => {
      const fixture = loadFixture('cluster-xr.json');
      const snapshot = JSON.stringify(fixture);
      const root = fixture.objects[0];

      buildTrace(root, fixture.objects, fixture.events, new Set());

      expect(JSON.stringify(fixture)).toBe(snapshot);
    });
  });

  describe('namespaced composites', () => {
    const app: K8sObject = {
      apiVersion: 'platform.example.io/v1alpha1',
      kind: 'App',
      metadata: { name: 'demo-app', namespace: 'demo', uid: 'app-uid' },
      spec: {
        crossplane: {
          resourceRefs: [
            { apiVersion: 'v1', kind: 'Service', name: 'demo-app' },
            { apiVersion: 'v1', kind: 'ConfigMap', name: 'demo-app' },
          ],
        },
      },
    };
    const service: K8sObject = { apiVersion: 'v1', kind: 'Service', metadata: { name: 'demo-app', namespace: 'demo' } };
    // Same name, another namespace: not the composite's composed resource.
    const stranger: K8sObject = { apiVersion: 'v1', kind: 'ConfigMap', metadata: { name: 'demo-app', namespace: 'other' } };

    it('resolves the composed resources of a namespaced composite in its own namespace', () => {
      const root = buildTrace(app, [service, stranger]);

      expect(root.namespace).toBe('demo');
      expect(root.children.map((child) => [child.id, child.presence])).toEqual([
        [nodeId('v1', 'Service', 'demo', 'demo-app'), 'present'],
        [nodeId('v1', 'ConfigMap', 'demo', 'demo-app'), 'missing'],
      ]);
      expect(childOf(root, 'Service').object?.metadata.namespace).toBe('demo');
    });

    it('reads a reference of a namespaced composite that names a namespace there', () => {
      const elsewhere: K8sObject = {
        ...app,
        spec: { crossplane: { resourceRefs: [{ apiVersion: 'v1', kind: 'ConfigMap', name: 'demo-app', namespace: 'other' }] } },
      };

      const root = buildTrace(elsewhere, [service, stranger]);

      expect(root.children.map((child) => [child.id, child.presence])).toEqual([
        [nodeId('v1', 'ConfigMap', 'other', 'demo-app'), 'present'],
      ]);
    });
  });

  describe('owner references', () => {
    const APP_UID = 'app-uid';
    const DEPLOYMENT_UID = 'deployment-uid';
    const REPLICASET_UID = 'replicaset-uid';

    function owned(apiVersion: string, kind: string, name: string, uid: string, owner: OwnerRef): K8sObject {
      return { apiVersion, kind, metadata: { name, namespace: 'demo', uid, ownerReferences: [owner] } };
    }

    const ownsApp: OwnerRef = { apiVersion: 'platform.example.io/v1alpha1', kind: 'App', name: 'demo-app', uid: APP_UID };
    const app: K8sObject = {
      apiVersion: 'platform.example.io/v1alpha1',
      kind: 'App',
      metadata: { name: 'demo-app', namespace: 'demo', uid: APP_UID },
      spec: { crossplane: { resourceRefs: [{ apiVersion: 'apps/v1', kind: 'Deployment', name: 'demo-app' }] } },
    };
    const deployment = owned('apps/v1', 'Deployment', 'demo-app', DEPLOYMENT_UID, ownsApp);
    const ownsDeployment: OwnerRef = { apiVersion: 'apps/v1', kind: 'Deployment', name: 'demo-app', uid: DEPLOYMENT_UID };

    it('adds objects owned by a node uid, recursively', () => {
      const replicaSet = owned('apps/v1', 'ReplicaSet', 'demo-app-644b', REPLICASET_UID, ownsDeployment);
      const ownsReplicaSet: OwnerRef = { apiVersion: 'apps/v1', kind: 'ReplicaSet', name: 'demo-app-644b', uid: REPLICASET_UID };
      const pod = owned('v1', 'Pod', 'demo-app-644b-abcde', 'pod-uid', ownsReplicaSet);

      const root = buildTrace(app, [deployment, replicaSet, pod]);

      const deploymentNode = childOf(root, 'Deployment');
      expect(deploymentNode.uid).toBe(DEPLOYMENT_UID);
      expect(deploymentNode.children.map((child) => child.kind)).toEqual(['ReplicaSet']);
      expect(childOf(deploymentNode, 'ReplicaSet').children.map((child) => child.kind)).toEqual(['Pod']);
    });

    it('ignores objects that are not owned by anything in the tree', () => {
      const stranger = owned('v1', 'ConfigMap', 'other', 'other-uid', { ...ownsApp, uid: 'some-other-uid' });
      const root = buildTrace(app, [deployment, stranger]);

      expect(root.children.map((child) => child.id)).toEqual([
        nodeId('apps/v1', 'Deployment', 'demo', 'demo-app'),
      ]);
      expect(childOf(root, 'Deployment').children).toEqual([]);
    });

    it('lists an object that is both a resource ref and owned by the node once', () => {
      const root = buildTrace(app, [deployment, deployment]);

      expect(root.children.map((child) => child.id)).toEqual([
        nodeId('apps/v1', 'Deployment', 'demo', 'demo-app'),
      ]);
    });

    it('lists a resource ref that is named twice once', () => {
      const twice: K8sObject = {
        ...app,
        spec: {
          crossplane: {
            resourceRefs: [
              { apiVersion: 'apps/v1', kind: 'Deployment', name: 'demo-app' },
              { apiVersion: 'apps/v1', kind: 'Deployment', name: 'demo-app', namespace: 'demo' },
            ],
          },
        },
      };
      const root = buildTrace(twice, [deployment]);

      expect(root.children).toHaveLength(1);
    });
  });

  describe('events', () => {
    const app: K8sObject = {
      apiVersion: 'platform.example.io/v1alpha1',
      kind: 'App',
      metadata: { name: 'demo-app', namespace: 'demo', uid: 'app-uid' },
      spec: { crossplane: { resourceRefs: [{ apiVersion: 'v1', kind: 'Service', name: 'demo-app' }] } },
    };
    const service: K8sObject = {
      apiVersion: 'v1',
      kind: 'Service',
      metadata: { name: 'demo-app', namespace: 'demo', uid: 'service-uid' },
    };

    function event(name: string, involvedObject: K8sEvent['involvedObject'], message: string): K8sEvent {
      return { apiVersion: 'v1', kind: 'Event', metadata: { name, namespace: 'demo' }, involvedObject, message };
    }

    it('matches events by uid, or by kind, name and namespace', () => {
      const events = [
        event('by-uid', { kind: 'Service', name: 'demo-app', namespace: 'demo', uid: 'service-uid' }, 'by uid'),
        event('by-identity', { kind: 'Service', name: 'demo-app', namespace: 'demo' }, 'by identity'),
        event('other-uid', { kind: 'Service', name: 'demo-app', uid: 'old-uid' }, 'other uid'),
        event('other-name', { kind: 'Service', name: 'demo-app', namespace: 'other', uid: 'service-uid' }, 'same uid'),
        event('other-kind', { kind: 'ServiceAccount', name: 'demo-app', namespace: 'demo' }, 'other kind'),
      ];
      const root = buildTrace(app, [service], events);

      // The uid wins over a differing kind, name or namespace.
      expect(root.events).toEqual([]);
      expect(childOf(root, 'Service').events.map((item) => item.metadata.name)).toEqual([
        'by-uid',
        'by-identity',
        'other-name',
      ]);
    });

    it('attaches events to a missing reference by kind, name and namespace', () => {
      const events = [event('route-event', { kind: 'Service', name: 'demo-app', namespace: 'demo' }, 'unhealthy')];
      const root = buildTrace(app, [], events);
      const serviceNode = childOf(root, 'Service');

      expect(serviceNode.presence).toBe('missing');
      expect(serviceNode.events.map((item) => item.reason ?? item.message)).toEqual(['unhealthy']);
    });
  });

  describe('cycles', () => {
    const A_UID = 'uid-a';
    const B_UID = 'uid-b';
    const C_UID = 'uid-c';
    const D_UID = 'uid-d';

    /** A composite named after its uid that references `refs` and is owned by `ownerUid`. */
    function layer(uid: string, refs: K8sObject[] = [], ownerUids: string[] = []): K8sObject {
      return {
        apiVersion: 'platform.example.io/v1alpha1',
        kind: 'Layer',
        metadata: {
          name: uid,
          namespace: 'demo',
          uid,
          ownerReferences: ownerUids.map((ownerUid) => ({
            apiVersion: 'platform.example.io/v1alpha1',
            kind: 'Layer',
            name: ownerUid,
            uid: ownerUid,
          })),
        },
        spec: {
          crossplane: {
            resourceRefs: refs.map((ref) => ({ apiVersion: ref.apiVersion, kind: ref.kind, name: ref.metadata.name })),
          },
        },
      };
    }

    it('leaves out a resource ref that points back at the root', () => {
      const root = buildTrace(layer(A_UID, [layer(A_UID)]), []);

      expect(root.children).toEqual([]);
    });

    it('cuts a cycle made of a resource ref and an owner reference', () => {
      const a = layer(A_UID);
      const b = layer(B_UID, [a], [A_UID]);

      const root = buildTrace(a, [b]);

      // b references and is owned by a, but a is already on the path from the root.
      expect(root.children.map((child) => child.uid)).toEqual([B_UID]);
      expect(childOf(root, 'Layer').children).toEqual([]);
    });

    it('keeps the rest of the tree below a cycle', () => {
      const a = layer(A_UID);
      const b = layer(B_UID, [a], [A_UID]);
      const c = layer(C_UID, [], [B_UID]);

      const root = buildTrace(a, [b, c]);

      expect(root.children.map((child) => child.uid)).toEqual([B_UID]);
      expect(childOf(root, 'Layer').children.map((child) => child.uid)).toEqual([C_UID]);
    });

    it('leaves out an object that lists itself as its owner', () => {
      const a = layer(A_UID, [], [A_UID]);
      const b = layer(B_UID, [], [A_UID]);

      const root = buildTrace(a, [a, b]);

      expect(root.children.map((child) => child.uid)).toEqual([B_UID]);
    });

    it('shows an object owned by two nodes under both', () => {
      const a = layer(A_UID);
      const b = layer(B_UID, [], [A_UID]);
      const c = layer(C_UID, [], [A_UID]);
      const d = layer(D_UID, [], [B_UID, C_UID]);

      const root = buildTrace(a, [b, c, d]);

      expect(root.children.map((child) => child.uid)).toEqual([B_UID, C_UID]);
      expect(root.children[0].children.map((child) => child.uid)).toEqual([D_UID]);
      expect(root.children[1].children.map((child) => child.uid)).toEqual([D_UID]);
    });
  });

  describe('purity', () => {
    it('does not mutate its arguments', () => {
      const fixture = loadFixture('failing-managed.json');
      const snapshot = JSON.stringify(fixture);
      const app = fixture.objects[0];

      const root = buildTrace(app, fixture.objects, fixture.events, new Set());

      expect(JSON.stringify(fixture)).toBe(snapshot);
      expect(root.object).toBe(app);
      expect(childOf(root, 'Deployment').events[0]).toBe(fixture.events[0]);
    });
  });
});

describe('nodeId', () => {
  it('joins apiVersion, kind, namespace and name', () => {
    expect(nodeId('apps/v1', 'Deployment', 'demo', 'demo-app')).toBe('apps/v1/Deployment/demo/demo-app');
  });

  it('keeps an empty segment for cluster-scoped resources', () => {
    expect(nodeId('rbac.authorization.k8s.io/v1', 'ClusterRole', '', 'reader')).toBe(
      'rbac.authorization.k8s.io/v1/ClusterRole//reader'
    );
  });
});
