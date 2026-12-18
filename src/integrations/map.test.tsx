import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { renderToStaticMarkup } from 'react-dom/server';
import { act, renderHook, waitFor } from '@testing-library/react';
import type { ReactElement } from 'react';
import { describe, expect, expectTypeOf, it, vi } from 'vitest';
import type { GraphEdge, GraphNode, GraphNodeStatus } from '@kinvolk/headlamp-plugin/lib/components/resourceMap/graph/graphModel';
import type { CRClassArgs } from '@kinvolk/headlamp-plugin/lib/lib/k8s/crd';
import { KubeObject } from '@kinvolk/headlamp-plugin/lib/lib/k8s/KubeObject';
import type { Glance, IconDefinition } from '@kinvolk/headlamp-plugin/lib/components/resourceMap/graphViewSlice';
import type { MapSource } from '../headlamp-ext.d';
import type { HeadlampRegistry } from '../headlamp/capabilities';
import { nodeId } from '../trace/build';
import type { K8sEvent, K8sObject } from '../trace/types';
import type { ClusterSnapshot } from '../xr/loader';
import type { HeadlampK8s, HeadlampKubeObjectClass, SdkK8sFits } from '../xr/headlamp';
import { mapEdgeId } from '../map/source';
import { statusEdges } from './map-helpers';
import { statusColors } from '../ui/theme';
import { fakeApiProxy, fakePluginLibrary, withoutRegisterFunctions, type FakeApiResponse, type FakePluginLibrary } from '../testing/headlamp-fakes';
import {
  apiGroupVersion,
  createCrossplaneMapSource,
  crossplaneMapGraph,
  CrossplaneGlance,
  FAILING_PATHS_SOURCE_ID,
  FAILING_PATHS_SOURCE_LABEL,
  GLANCE_ID,
  graphNodeStatus,
  headlampKubeObjectWrapper,
  loadCrossplaneMapSnapshot,
  MAP_SOURCE_ID,
  MAP_SOURCE_LABEL,
  registerCrossplaneGlance,
  registerCrossplaneKindIcons,
  registerCrossplaneMapSource,
  type CrossplaneGraphNodeData,
  type KubeObjectWrapper,
  type MapSourceLibrary,
} from './map';
import {
  discoveredCrossplaneKinds,
  edgeColor,
  edgeDataOf,
  filterFailingPaths,
  isManagedResourceGroup,
  registerKindIcons,
  rootCauseSummary,
  type CrossplaneGraphEdgeData,
} from './map-helpers';

/**
 * The SDK's `KubeObject` class, as the fake classes of the `K8s` below extend it.
 *
 * The SDK's module needs a browser (it reads the store and the router), so,
 * as `src/index.test.tsx` does with the SDK's entry module, the test replaces
 * it with the one thing the fakes need at run time: a class that keeps the
 * JSON and the cluster it was built with, and answers `_class()`, which
 * Headlamp's map calls on every node (`KubeObject.isClassOf`). The type is
 * the SDK's own, so the fakes are checked against it.
 */
vi.mock('@kinvolk/headlamp-plugin/lib/lib/k8s/KubeObject', () => ({
  KubeObject: class FakeKubeObject {
    jsonData: unknown;
    _clusterName: string;
    constructor(json: unknown, cluster?: string) {
      this.jsonData = json;
      this._clusterName = cluster ?? '';
    }
    get cluster() {
      return this._clusterName;
    }
    _class() {
      return this.constructor;
    }
  },
}));

/** A fake class of a built-in kind, as Headlamp's `K8s.ResourceClasses` hold them: `static kind` and `apiName` beside the `KubeObject` it extends. */
function resourceClass(kind: string, apiName: string): HeadlampKubeObjectClass {
  return class FakeResource extends KubeObject {
    static kind = kind;
    static apiName = apiName;
  };
}

/**
 * A fake of Headlamp's `K8s`: the classes of the built-in kinds the fixtures
 * use, as `K8s.ResourceClasses` hold them, and `crd.makeCustomResourceClass`,
 * which records each call and answers a class of the kind it was asked for,
 * as Headlamp's does. `builtIn` leaves kinds out, for a Headlamp that knows
 * fewer of them; `custom` is what `makeCustomResourceClass` was asked for.
 */
function fakeK8s(
  builtIn: Record<string, string> = { Deployment: 'deployments', Service: 'services', ServiceAccount: 'serviceaccounts', HTTPRoute: 'httproutes' }
): { k8s: HeadlampK8s; custom: CRClassArgs[] } {
  const custom: CRClassArgs[] = [];
  const k8s = {
    ResourceClasses: Object.fromEntries(Object.entries(builtIn).map(([kind, apiName]) => [kind, resourceClass(kind, apiName)])),
    crd: {
      makeCustomResourceClass(args: CRClassArgs): HeadlampKubeObjectClass {
        custom.push(args);
        return class FakeCustomResource extends KubeObject {
          static kind = args.kind;
          static apiName = args.pluralName;
          static apiVersion = args.apiInfo.map(({ group, version }) => (group ? `${group}/${version}` : version));
          static isNamespaced = args.isNamespaced;
        };
      },
    },
    // The SDK's own shapes, checked here: `satisfies` fails `npm run tsc` when a fake drifts from them.
  } satisfies HeadlampK8s;
  return { k8s, custom };
}

/** A Headlamp that knows every kind of the fixtures; its `custom` records what it was asked for. */
const K8S = fakeK8s();

/** The wrapper of a Headlamp on cluster `main`: the default one knows every kind of the fixtures. */
function wrapperOf(k8s: Partial<HeadlampK8s> | undefined = K8S.k8s): KubeObjectWrapper {
  return headlampKubeObjectWrapper(k8s, 'main');
}

/** Whether `object` is a real Headlamp `KubeObject`: one the map can call `_class()` on. */
function isKubeObject(object: GraphNode['kubeObject'] | undefined): boolean {
  return object !== undefined && typeof object._class === 'function';
}

interface Fixture {
  description: string;
  objects: K8sObject[];
  events: K8sEvent[];
}

const FIXTURES_DIR = join(import.meta.dirname, '../../fixtures/');

/** Loads a fixture the way `src/trace/build.test.ts` does. */
function loadFixture(file: string): Fixture {
  return JSON.parse(readFileSync(join(FIXTURES_DIR, file), 'utf8')) as Fixture;
}

const FIXTURES: Record<string, Fixture> = {
  'failing-managed': loadFixture('failing-managed.json'),
  healthy: loadFixture('healthy.json'),
  'missing-ref': loadFixture('missing-ref.json'),
};

/** The composite (`App/demo-app`) and its four references, which every fixture shares. */
const APP = nodeId('platform.example.io/v1alpha1', 'App', 'demo', 'demo-app');
const CHILDREN = [
  nodeId('apps/v1', 'Deployment', 'demo', 'demo-app'),
  nodeId('gateway.networking.k8s.io/v1', 'HTTPRoute', 'demo', 'demo-app'),
  nodeId('v1', 'ServiceAccount', 'demo', 'demo-app'),
  nodeId('v1', 'Service', 'demo', 'demo-app'),
];

/** The loader snapshot of a fixture, as `loadSnapshot` builds it from a cluster serving the fixture. */
function snapshotOf(fixture: Fixture, unreadableIds: ReadonlySet<string> = new Set()): ClusterSnapshot {
  return {
    composites: fixture.objects.filter((object) => object.kind === 'App'),
    objects: fixture.objects,
    events: fixture.events,
    unreadableIds: new Set(unreadableIds),
    notices: [],
  };
}

/** `kind/name` of each node, in graph order. */
function labelled(nodes: readonly GraphNode[]): string[] {
  return nodes.map((node) => `${node.subtitle}/${node.label}`);
}

/** The node's trace description. */
function data(node: GraphNode): CrossplaneGraphNodeData {
  return node.data as CrossplaneGraphNodeData;
}

/** The node with the given id, which the graph holds. */
function nodeOf(nodes: readonly GraphNode[], id: string): GraphNode {
  const node = nodes.find((candidate) => candidate.id === id);
  if (!node) {
    throw new Error(`The graph has no node ${id}`);
  }
  return node;
}

/** `[source, target]` of each edge. */
function linked(edges: readonly GraphEdge[]): [string, string][] {
  return edges.map((edge) => [edge.source, edge.target]);
}

/** The data of each edge, keyed by the node it reaches, as `crossplaneMapGraph` wrote it. */
function edgeDataByTarget(edges: readonly GraphEdge[]): Record<string, CrossplaneGraphEdgeData> {
  return Object.fromEntries(edges.map((edge) => [edge.target, edgeDataOf(edge)]));
}

/** A map source library with the `register*` functions of the fake, and `K8s`, as a Headlamp that exposes it to plugins has it. */
type FakePluginLibraryWithK8s = FakePluginLibrary & { K8s: HeadlampK8s };

/** A map source that is registered, as `registerCrossplaneMapSource` returns one. */
function registered(library: HeadlampRegistry): MapSource {
  const source = registerCrossplaneMapSource(library);
  if (!source) {
    throw new Error('The map source was not registered');
  }
  return source;
}

describe('graphNodeStatus', () => {
  it('maps the rolled-up statuses of src/trace/rollup.ts onto the three statuses of a Headlamp map node', () => {
    expect(graphNodeStatus('ready')).toBe('success');
    expect(graphNodeStatus('unknown')).toBe('warning');
    for (const status of ['failing', 'missing', 'not-readable'] as const) {
      expect(graphNodeStatus(status)).toBe('error');
    }
  });
});

describe('apiGroupVersion', () => {
  it('splits an apiVersion into its group and version, with an empty group for the core group', () => {
    expect(apiGroupVersion('apps/v1')).toEqual({ group: 'apps', version: 'v1' });
    expect(apiGroupVersion('gateway.networking.k8s.io/v1')).toEqual({ group: 'gateway.networking.k8s.io', version: 'v1' });
    expect(apiGroupVersion('v1')).toEqual({ group: '', version: 'v1' });
  });
});

describe('the SDK types the map source is written against', () => {
  it('are the SDK\'s own: its `K8s` fits `HeadlampK8s`, so the fake above is checked against nothing narrower than the SDK', () => {
    expectTypeOf<SdkK8sFits>().toEqualTypeOf<true>();
  });
});

describe('crossplaneMapGraph', () => {
  it('gives the healthy fixture five success nodes, each carrying its cluster object, linked from the composite', () => {
    const fixture = FIXTURES.healthy;
    const before = JSON.stringify(fixture.objects);

    const graph = crossplaneMapGraph(snapshotOf(fixture), wrapperOf(K8S.k8s));

    expect(JSON.stringify(fixture.objects)).toBe(before);
    expect(labelled(graph.nodes)).toEqual(['App/demo-app', 'Deployment/demo-app', 'HTTPRoute/demo-app', 'ServiceAccount/demo-app', 'Service/demo-app']);
    expect(graph.nodes.map((node) => node.status)).toEqual(['success', 'success', 'success', 'success', 'success']);
    // Each node opens its own object: the `kubeObject` is the object of the snapshot, as the API returned it.
    expect(graph.nodes.map((node) => [node.id, node.kubeObject?.jsonData])).toEqual([
      [APP, fixture.objects[0]],
      [CHILDREN[0], fixture.objects[1]],
      [CHILDREN[1], fixture.objects[2]],
      [CHILDREN[2], fixture.objects[3]],
      [CHILDREN[3], fixture.objects[4]],
    ]);
    expect(nodeOf(graph.nodes, CHILDREN[1]).kubeObject?.jsonData).toMatchObject({
      apiVersion: 'gateway.networking.k8s.io/v1',
      kind: 'HTTPRoute',
      metadata: { name: 'demo-app', namespace: 'demo' },
    });
    expect(linked(graph.edges)).toEqual(CHILDREN.map((child) => [APP, child]));
    expect(graph.edges.map((edge) => edge.id)).toEqual(CHILDREN.map((child) => mapEdgeId(APP, child)));
    // Every edge connects two nodes of the graph.
    const ids = new Set(graph.nodes.map((node) => node.id));
    expect(graph.edges.every((edge) => ids.has(edge.source) && ids.has(edge.target))).toBe(true);
  });

  it('carries, beside the status of the map, the trace statuses of the object for a glance to read', () => {
    const graph = crossplaneMapGraph(snapshotOf(FIXTURES.healthy), wrapperOf(K8S.k8s));

    expect(data(graph.nodes[0])).toEqual({
      id: APP,
      apiVersion: 'platform.example.io/v1alpha1',
      kind: 'App',
      name: 'demo-app',
      namespace: 'demo',
      status: 'ready',
      ownStatus: 'ready',
      ready: 'True',
      synced: 'True',
      presence: 'present',
      // The nine-state status of `src/trace/status.ts`, with the stale flag of the same evaluation.
      nodeStatus: 'Ready',
      stale: false,
    });
    // A composed resource is Ready in the nine-state model only when the composition sets its condition;
    // a Service has none, so it is Unknown there while its v0.1 status, which the map reads, is ready.
    expect(data(nodeOf(graph.nodes, CHILDREN[3]))).toMatchObject({ status: 'ready', nodeStatus: 'Unknown', stale: false });
  });

  it('marks the composite and its failing Deployment as errors of the failing-managed fixture, with the reason in the data', () => {
    const graph = crossplaneMapGraph(snapshotOf(FIXTURES['failing-managed']), wrapperOf(K8S.k8s));

    const statuses: [string, GraphNodeStatus | undefined][] = graph.nodes.map((node) => [`${node.subtitle}/${node.label}`, node.status]);
    expect(statuses).toEqual([
      ['App/demo-app', 'error'],
      ['Deployment/demo-app', 'error'],
      ['HTTPRoute/demo-app', 'success'],
      ['ServiceAccount/demo-app', 'success'],
      ['Service/demo-app', 'success'],
    ]);
    const deployment = nodeOf(graph.nodes, CHILDREN[0]);
    expect(deployment.kubeObject?.jsonData).toMatchObject({ kind: 'Deployment', metadata: { name: 'demo-app' } });
    expect(data(deployment)).toMatchObject({
      status: 'failing',
      ownStatus: 'failing',
      reason: 'Failed',
      message: 'Failed to pull image "ghcr.io/example/demo-app:v9.9.9": not found',
      nodeStatus: 'Failing',
    });
    expect(graph.edges).toHaveLength(4);
  });

  it('keeps the missing HTTPRoute of the missing-ref fixture as an error node without a kubeObject, with its edge', () => {
    const graph = crossplaneMapGraph(snapshotOf(FIXTURES['missing-ref']), wrapperOf(K8S.k8s));

    expect(graph.nodes).toHaveLength(5);
    const route = nodeOf(graph.nodes, CHILDREN[1]);
    expect(route).toMatchObject({ id: CHILDREN[1], label: 'demo-app', subtitle: 'HTTPRoute', status: 'error' });
    // There is no object to open: the reference was not found in the cluster.
    expect(route).not.toHaveProperty('kubeObject');
    expect(data(route)).toMatchObject({ presence: 'missing', status: 'missing', ownStatus: 'missing', reason: 'NotFound', nodeStatus: 'Missing' });
    expect(linked(graph.edges)).toEqual(CHILDREN.map((child) => [APP, child]));
    expect(graph.nodes.map((node) => node.status)).toEqual(['error', 'success', 'error', 'success', 'success']);
    // The objects that exist still open.
    expect(graph.nodes.filter((node) => node.kubeObject).map((node) => node.id)).toEqual([APP, CHILDREN[0], CHILDREN[2], CHILDREN[3]]);
  });

  it('keeps a reference the user may not read as an error node without a kubeObject', () => {
    const fixture = FIXTURES['missing-ref'];
    const snapshot = snapshotOf(fixture, new Set([CHILDREN[0]]));
    // The kind could not be listed, so the cluster returned no Deployment.
    snapshot.objects = fixture.objects.filter((object) => object.kind !== 'Deployment');
    const graph = crossplaneMapGraph(snapshot, wrapperOf(K8S.k8s));

    const deployment = nodeOf(graph.nodes, CHILDREN[0]);
    expect(deployment.status).toBe('error');
    expect(deployment).not.toHaveProperty('kubeObject');
    expect(data(deployment)).toMatchObject({ presence: 'not-readable', status: 'not-readable', nodeStatus: 'Forbidden' });
  });

  it('gives an empty graph for a snapshot without composites', () => {
    expect(crossplaneMapGraph({ composites: [], objects: [], events: [], unreadableIds: new Set(), notices: [] })).toEqual({ nodes: [], edges: [] });
  });

  it('gives no node a kubeObject without a wrapper, rather than the raw JSON of the object', () => {
    const graph = crossplaneMapGraph(snapshotOf(FIXTURES.healthy));

    expect(labelled(graph.nodes)).toHaveLength(5);
    expect(graph.nodes.some((node) => 'kubeObject' in node)).toBe(false);
  });
});

describe('headlampKubeObjectWrapper', () => {
  /** The `kubeObject` of each node, by id. */
  function kubeObjectsOf(fixture: Fixture, k8s: Partial<HeadlampK8s> | undefined = K8S.k8s): Record<string, NonNullable<GraphNode['kubeObject']>> {
    const objects: Record<string, NonNullable<GraphNode['kubeObject']>> = {};
    for (const node of crossplaneMapGraph(snapshotOf(fixture), headlampKubeObjectWrapper(k8s, 'main')).nodes) {
      if (node.kubeObject) {
        objects[node.id] = node.kubeObject;
      }
    }
    return objects;
  }

  it('gives every node a real Headlamp KubeObject, with `_class()` for the map, holding the object and the cluster', () => {
    const kubeObjects = kubeObjectsOf(FIXTURES.healthy);
    const fixture = FIXTURES.healthy;

    // Headlamp's `GraphView` calls `KubeObject.isClassOf(node.kubeObject)`, which calls `_class()` on each:
    // the crash of issue #100 is a node whose `kubeObject` has none.
    expect(Object.values(kubeObjects).every(isKubeObject)).toBe(true);
    expect([...Object.keys(kubeObjects)]).toEqual([APP, ...CHILDREN]);
    // The JSON is the object of the snapshot itself, and the object is not the JSON: it is an instance of a class.
    expect(kubeObjects[APP].jsonData).toBe(fixture.objects[0]);
    for (const [id, object] of Object.entries(kubeObjects)) {
      expect(object).not.toBe(object.jsonData);
      expect(id).toBe(nodeId(object.jsonData.apiVersion, object.jsonData.kind, object.jsonData.metadata.namespace ?? '', object.jsonData.metadata.name));
    }
    // The cluster the map is on, for Headlamp's link to the object's page.
    expect(Object.values(kubeObjects).every((object) => object.cluster === 'main')).toBe(true);
  });

  it('instantiates a kind Headlamp knows from its class in `K8s.ResourceClasses`, and asks `makeCustomResourceClass` for none of them', () => {
    const { k8s, custom } = fakeK8s();
    const kubeObjects = kubeObjectsOf(FIXTURES.healthy, k8s);

    for (const [id, kind, apiName] of [
      [CHILDREN[0], 'Deployment', 'deployments'],
      [CHILDREN[1], 'HTTPRoute', 'httproutes'],
      [CHILDREN[2], 'ServiceAccount', 'serviceaccounts'],
      [CHILDREN[3], 'Service', 'services'],
    ] as const) {
      const Class = kubeObjects[id]._class();
      expect(Class.kind).toBe(kind);
      expect(Class.apiName).toBe(apiName);
      expect(kubeObjects[id]).toBeInstanceOf(Class);
    }
    // Only the composite, a custom resource, needs a class built.
    expect(custom.map((args) => args.kind)).toEqual(['App']);
  });

  it('gives a custom resource the class `crd.makeCustomResourceClass` builds from its apiVersion, kind and scope, once per kind', () => {
    // A second composite, of the same kind and scope, in the same snapshot: one class serves both.
    const fixture = FIXTURES.healthy;
    const second: K8sObject = { ...structuredClone(fixture.objects[0]), metadata: { ...fixture.objects[0].metadata, name: 'demo-app-2' } };
    const snapshot = snapshotOf(fixture);
    snapshot.objects = [...fixture.objects, second];
    snapshot.composites = [fixture.objects[0], second];
    const { k8s, custom } = fakeK8s();

    const graph = crossplaneMapGraph(snapshot, wrapperOf(k8s));
    const apps = graph.nodes.filter((node) => node.subtitle === 'App');

    expect(apps).toHaveLength(2);
    expect(custom).toEqual([
      {
        apiInfo: [{ group: 'platform.example.io', version: 'v1alpha1' }],
        isNamespaced: true,
        kind: 'App',
        singularName: 'app',
        pluralName: 'apps',
      },
    ]);
    const AppClass = apps[0].kubeObject?._class();
    expect(AppClass).toBeDefined();
    expect(apps[1].kubeObject?._class()).toBe(AppClass);
    expect(AppClass?.kind).toBe('App');
    expect(AppClass?.apiName).toBe('apps');
    expect(AppClass?.apiVersion).toEqual(['platform.example.io/v1alpha1']);
    expect(AppClass?.isNamespaced).toBe(true);
    expect(apps.every((node) => isKubeObject(node.kubeObject))).toBe(true);
  });

  it('builds a class per apiVersion, kind and scope: a cluster-scoped kind and a core-group kind each get their own', () => {
    const clusterScoped: K8sObject = {
      apiVersion: 'platform.example.io/v1alpha1',
      kind: 'ClusterApp',
      metadata: { name: 'demo-cluster-app' },
      spec: { crossplane: { resourceRefs: [{ apiVersion: 'v1', kind: 'Secret', name: 'demo-app' }] } },
      status: { conditions: [{ type: 'Ready', status: 'True' }] },
    };
    const secret: K8sObject = { apiVersion: 'v1', kind: 'Secret', metadata: { name: 'demo-app' }, type: 'Opaque' };
    const snapshot: ClusterSnapshot = { composites: [clusterScoped], objects: [clusterScoped, secret], events: [], unreadableIds: new Set(), notices: [] };
    const { k8s, custom } = fakeK8s({ Deployment: 'deployments' });

    const graph = crossplaneMapGraph(snapshot, wrapperOf(k8s));

    expect(labelled(graph.nodes)).toEqual(['ClusterApp/demo-cluster-app', 'Secret/demo-app']);
    expect(custom).toEqual([
      {
        apiInfo: [{ group: 'platform.example.io', version: 'v1alpha1' }],
        isNamespaced: false,
        kind: 'ClusterApp',
        singularName: 'clusterapp',
        pluralName: 'clusterapps',
      },
      { apiInfo: [{ group: '', version: 'v1' }], isNamespaced: false, kind: 'Secret', singularName: 'secret', pluralName: 'secrets' },
    ]);
    expect(graph.nodes.every((node) => isKubeObject(node.kubeObject))).toBe(true);
  });

  it('omits the kubeObject of a kind Headlamp has no class for when it offers no makeCustomResourceClass', () => {
    const { k8s } = fakeK8s({ Deployment: 'deployments' });
    const withoutCrd = { ResourceClasses: k8s.ResourceClasses } satisfies Partial<HeadlampK8s>;
    const graph = crossplaneMapGraph(snapshotOf(FIXTURES.healthy), wrapperOf(withoutCrd));

    // The Deployment Headlamp knows opens; the others have no class to be an instance of, and are not the raw JSON.
    expect(graph.nodes.filter((node) => node.kubeObject).map((node) => node.id)).toEqual([CHILDREN[0]]);
    expect(isKubeObject(nodeOf(graph.nodes, CHILDREN[0]).kubeObject)).toBe(true);
    for (const node of graph.nodes.filter((candidate) => candidate.id !== CHILDREN[0])) {
      expect(node).not.toHaveProperty('kubeObject');
    }
  });

  it('omits every kubeObject in a Headlamp that offers neither ResourceClasses nor makeCustomResourceClass, instead of the raw JSON', () => {
    for (const k8s of [undefined, {}] as const) {
      const graph = crossplaneMapGraph(snapshotOf(FIXTURES.healthy), headlampKubeObjectWrapper(k8s));

      expect(labelled(graph.nodes)).toHaveLength(5);
      expect(graph.nodes.some((node) => 'kubeObject' in node)).toBe(false);
    }
  });

  it('does not read the Secret data of a connection secret: the object is handed to Headlamp as the API returned it', () => {
    const secret: K8sObject = { apiVersion: 'v1', kind: 'Secret', metadata: { name: 'demo-app' }, data: { password: 'aGVsbG8=' } };
    const wrapped = wrapperOf()(secret);

    expect(wrapped?.jsonData).toBe(secret);
    expect(wrapped?._class().kind).toBe('Secret');
  });
});

/** What an `ApiProxy` answers from a map keyed by path, as `src/map/source.test.ts` uses: the body, an error to reject with, or a rejection for a path nothing answers. */
function serving(answers: Record<string, unknown>): FakeApiResponse {
  return (path: string) => {
    if (!(path in answers)) {
      throw new Error(`unexpected request ${path}`);
    }
    const answer = answers[path];
    if (answer instanceof Error) {
      throw answer;
    }
    return answer;
  };
}

/** What a cluster serving the fixture's objects answers, with one composite kind, `App`. */
function clusterAnswers(fixture: Fixture): Record<string, unknown> {
  const kind = (name: string, resource: string) => ({ resources: [{ name, kind: resource }] });
  const list = (ofKind: string) => ({ items: fixture.objects.filter((object) => object.kind === ofKind) });
  return {
    '/apis/apiextensions.crossplane.io/v1': kind('compositeresourcedefinitions', 'CompositeResourceDefinition'),
    '/apis/apiextensions.crossplane.io/v1/compositeresourcedefinitions': {
      items: [
        {
          apiVersion: 'apiextensions.crossplane.io/v1',
          kind: 'CompositeResourceDefinition',
          spec: {
            group: 'platform.example.io',
            scope: 'Namespaced',
            names: { kind: 'App', plural: 'apps' },
            versions: [{ name: 'v1alpha1', served: true, storage: true }],
          },
        },
      ],
    },
    '/apis/platform.example.io/v1alpha1': kind('apps', 'App'),
    '/apis/platform.example.io/v1alpha1/apps': list('App'),
    '/apis/apps/v1': kind('deployments', 'Deployment'),
    '/apis/apps/v1/deployments': list('Deployment'),
    '/apis/gateway.networking.k8s.io/v1': kind('httproutes', 'HTTPRoute'),
    '/apis/gateway.networking.k8s.io/v1/httproutes': list('HTTPRoute'),
    '/api/v1': {
      resources: [
        { name: 'events', kind: 'Event' },
        { name: 'serviceaccounts', kind: 'ServiceAccount' },
        { name: 'services', kind: 'Service' },
      ],
    },
    '/api/v1/serviceaccounts': list('ServiceAccount'),
    '/api/v1/services': list('Service'),
    '/api/v1/events': { items: fixture.events },
  };
}

describe('registerCrossplaneMapSource', () => {
  it('registers the complete source, and beside it the failing-paths one, each of the shape Headlamp loads, { id, label, icon, useData }, and not { name, load }', () => {
    const library = fakePluginLibrary();

    const source = registered(library);

    // The failing-paths view is opt-in: a second source the map lists beside the complete one.
    expect(library.mapSources).toHaveLength(2);
    expect(library.mapSources[0]).toBe(source);
    expect(library.mapSources[1]).toMatchObject({ id: FAILING_PATHS_SOURCE_ID, label: FAILING_PATHS_SOURCE_LABEL });
    expect('useData' in library.mapSources[1] && typeof library.mapSources[1].useData).toBe('function');
    expect(library.mapSources[1]).not.toHaveProperty('name');
    expect(library.mapSources[1]).not.toHaveProperty('load');
    expect(source).toMatchObject({ id: MAP_SOURCE_ID, label: MAP_SOURCE_LABEL });
    expect(MAP_SOURCE_ID).toBe('crossplane');
    expect(MAP_SOURCE_LABEL).toBe('Crossplane');
    expect(FAILING_PATHS_SOURCE_ID).toBe('crossplane-failing-paths');
    expect(typeof source.useData).toBe('function');
    expect(source).not.toHaveProperty('name');
    expect(source).not.toHaveProperty('load');
    // The icon is the bundled Crossplane logo, in the colour of the text around it.
    const icon = renderToStaticMarkup(source.icon ?? null);
    expect(icon).toContain('viewBox="0 0 900 900"');
    expect(icon).toContain('fill="currentColor"');
  });

  it('registers nothing, without throwing, in a Headlamp whose library has no registerMapSource', () => {
    const library = fakePluginLibrary();

    expect(registerCrossplaneMapSource(withoutRegisterFunctions(library, 'registerMapSource'))).toBeNull();
    expect(library.mapSources).toEqual([]);
    expect(library.ApiProxy.paths).toEqual([]);
  });

  it('registers nothing for a library that is not an object, or whose ApiProxy cannot request', () => {
    expect(registerCrossplaneMapSource(null)).toBeNull();
    expect(registerCrossplaneMapSource(undefined)).toBeNull();
    const library = fakePluginLibrary();
    const source = registerCrossplaneMapSource({ ...library, ApiProxy: {} });
    expect(source).toBeNull();
    expect(library.mapSources).toEqual([]);
  });

  it('registers the same source in a Headlamp that exposes `K8s` and in one that does not', () => {
    const withK8s: FakePluginLibraryWithK8s = { ...fakePluginLibrary(), K8s: K8S.k8s };
    const withoutK8s = fakePluginLibrary();

    expect(registered(withK8s)).toMatchObject({ id: MAP_SOURCE_ID, label: MAP_SOURCE_LABEL, useData: expect.any(Function) });
    expect(withK8s.mapSources.map((source) => source.id)).toEqual([MAP_SOURCE_ID, FAILING_PATHS_SOURCE_ID]);
    expect(registered(withoutK8s)).toMatchObject({ id: MAP_SOURCE_ID, label: MAP_SOURCE_LABEL, useData: expect.any(Function) });
    expect(withoutK8s.mapSources.map((source) => source.id)).toEqual([MAP_SOURCE_ID, FAILING_PATHS_SOURCE_ID]);
  });

  it('registers the kind icon and the glance through the same call, gated by the functions the Headlamp offers', () => {
    const library = fakePluginLibrary();

    registered(library);

    // `registerKindIcon` is called for the definition kind every Crossplane installation has; the composite and
    // managed resource kinds are the cluster's own and are registered as the map discovers them.
    expect(library.kindIcons).toHaveLength(1);
    expect(library.kindIcons[0].slice(0, 1)).toEqual(['CompositeResourceDefinition']);
    expect(library.kindIcons[0][2]).toBe('apiextensions.crossplane.io');
    expect(renderToStaticMarkup(library.kindIcons[0][1].icon)).toContain('fill="currentColor"');
    expect(library.glances).toHaveLength(1);
    expect(library.glances[0]).toMatchObject({ id: GLANCE_ID, component: expect.any(Function) });
  });

  it('registers no kind icon and no glance in a Headlamp without the two functions, and still the map sources', () => {
    const library = fakePluginLibrary();
    const older = withoutRegisterFunctions(library, 'registerKindIcon', 'registerKubeObjectGlance');

    expect(registered(older)).toMatchObject({ id: MAP_SOURCE_ID });

    expect(library.kindIcons).toEqual([]);
    expect(library.glances).toEqual([]);
  });

  it('registers each alone, where the Headlamp offers only one of the two', () => {
    const iconsOnly = withoutRegisterFunctions(fakePluginLibrary(), 'registerKubeObjectGlance');
    const glanceOnly = withoutRegisterFunctions(fakePluginLibrary(), 'registerKindIcon');

    registered(iconsOnly);
    registered(glanceOnly);

    expect(iconsOnly.kindIcons).toHaveLength(1);
    expect(iconsOnly.glances).toEqual([]);
    expect(glanceOnly.kindIcons).toEqual([]);
    expect(glanceOnly.glances).toHaveLength(1);
  });

  it('registers nothing of the two for a library that is not an object, without throwing', () => {
    for (const registry of [null, undefined] as const) {
      expect(registerCrossplaneKindIcons(registry)).toBe(false);
      expect(registerCrossplaneGlance(registry)).toBeNull();
    }
  });
});

describe('the map source data', () => {
  it('loads nothing until the map asks for the data, then loads the graph once through ApiProxy', async () => {
    const proxy = fakeApiProxy(serving(clusterAnswers(FIXTURES.healthy)));
    const { k8s } = fakeK8s();
    const source = createCrossplaneMapSource({ ApiProxy: proxy, K8s: k8s, Utils: { getCluster: () => 'main' } });

    expect(proxy.paths).toEqual([]);
    const { result } = renderHook(() => source.useData());
    expect(result.current).toBeNull();

    await waitFor(() => expect(result.current).not.toBeNull());
    const graph = result.current;
    if (!graph) {
      throw new Error('The map source did not load its graph');
    }
    expect(labelled(graph.nodes ?? [])).toEqual(['App/demo-app', 'Deployment/demo-app', 'HTTPRoute/demo-app', 'ServiceAccount/demo-app', 'Service/demo-app']);
    expect(graph.nodes?.map((node) => node.status)).toEqual(['success', 'success', 'success', 'success', 'success']);
    // Every node opens a real Headlamp `KubeObject`, of the cluster the map is on: never the raw JSON, which crashes the map.
    expect(graph.nodes?.every((node) => isKubeObject(node.kubeObject))).toBe(true);
    expect(graph.nodes?.every((node) => node.kubeObject?.cluster === 'main')).toBe(true);
    expect(graph.edges).toHaveLength(4);
    // The composites were listed once: the one list request of the composite kind.
    expect(proxy.paths.filter((path) => path === '/apis/platform.example.io/v1alpha1/apps')).toHaveLength(1);
    // The graph is the one of the snapshot of the same cluster, wrapped the same way.
    expect(graph).toEqual(
      crossplaneMapGraph(await loadCrossplaneMapSnapshot(fakeApiProxy(serving(clusterAnswers(FIXTURES.healthy)))), wrapperOf(k8s))
    );
  });

  it('gives nodes without a kubeObject in a Headlamp whose library has no `K8s`, and still draws the graph', async () => {
    const source = createCrossplaneMapSource({ ApiProxy: fakeApiProxy(serving(clusterAnswers(FIXTURES.healthy))) });
    const { result } = renderHook(() => source.useData());

    await waitFor(() => expect(result.current).not.toBeNull());

    expect(labelled(result.current?.nodes ?? [])).toHaveLength(5);
    expect(result.current?.nodes?.some((node) => 'kubeObject' in node)).toBe(false);
  });

  it('wraps the nodes for the cluster of the page when the library has no Utils.getCluster', async () => {
    const previousPathname = window.location.pathname;
    window.history.replaceState({}, '', '/c/other/map');
    const source = createCrossplaneMapSource({ ApiProxy: fakeApiProxy(serving(clusterAnswers(FIXTURES.healthy))), K8s: K8S.k8s });
    const { result } = renderHook(() => source.useData());

    try {
      await waitFor(() => expect(result.current).not.toBeNull());
      expect(result.current?.nodes?.every((node) => node.kubeObject?.cluster === 'other')).toBe(true);
    } finally {
      window.history.replaceState({}, '', previousPathname);
    }
  });

  it('answers the same graph on every call, without loading again', async () => {
    const proxy = fakeApiProxy(serving(clusterAnswers(FIXTURES.healthy)));
    const source = createCrossplaneMapSource({ ApiProxy: proxy });
    const { result, rerender } = renderHook(() => source.useData());
    await waitFor(() => expect(result.current).not.toBeNull());
    const loaded = result.current;
    const requests = proxy.paths.length;

    rerender();

    expect(result.current).toBe(loaded);
    expect(proxy.paths).toHaveLength(requests);
  });

  it('draws a kind the user may not list as a not readable error node, with the notice in the snapshot', async () => {
    const answers = clusterAnswers(FIXTURES.healthy);
    answers['/apis/apps/v1/deployments'] = new Error('deployments.apps is forbidden: User "dev" cannot list resource "deployments"');
    const source = createCrossplaneMapSource({ ApiProxy: fakeApiProxy(serving(answers)) });
    const { result } = renderHook(() => source.useData());

    await waitFor(() => expect(result.current).not.toBeNull());
    const deployment = nodeOf(result.current?.nodes ?? [], CHILDREN[0]);
    expect(deployment.status).toBe('error');
    expect(deployment).not.toHaveProperty('kubeObject');
    expect(data(deployment)).toMatchObject({ presence: 'not-readable', nodeStatus: 'Forbidden' });
    expect(result.current?.edges).toHaveLength(4);
  });

  it('gives an empty graph, without throwing, when the cluster cannot be reached at all', async () => {
    const source = createCrossplaneMapSource({
      ApiProxy: { request: () => Promise.reject(new Error('Failed to fetch')) },
    });
    const { result } = renderHook(() => source.useData());

    await act(async () => {
      await Promise.resolve();
    });
    await waitFor(() => expect(result.current).not.toBeNull());
    expect(result.current).toEqual({ nodes: [], edges: [] });
  });

  it('keeps the notices of the load for a caller that shows them', async () => {
    const answers = clusterAnswers(FIXTURES.healthy);
    answers['/apis/gateway.networking.k8s.io/v1/httproutes'] = new Error('httproutes.gateway.networking.k8s.io is forbidden');

    const snapshot = await loadCrossplaneMapSnapshot(fakeApiProxy(serving(answers)));

    expect(snapshot.notices).toEqual([
      'Could not list HTTPRoute (gateway.networking.k8s.io/v1): httproutes.gateway.networking.k8s.io is forbidden',
    ]);
    expect([...snapshot.unreadableIds]).toEqual([CHILDREN[1]]);
    expect(snapshot.composites).toHaveLength(1);
  });
});

describe('the status of an edge', () => {
  it('is ready on every edge of the healthy fixture, in the calm colour of the palette', () => {
    const graph = crossplaneMapGraph(snapshotOf(FIXTURES.healthy), wrapperOf(K8S.k8s));

    expect(graph.edges).toHaveLength(4);
    const byTarget = edgeDataByTarget(graph.edges);
    for (const edge of graph.edges) {
      expect(edgeDataOf(edge)).toEqual({
        status: 'ready',
        sourceStatus: 'ready',
        targetStatus: 'ready',
        // The composite is Ready; the nine-state status is the worse of it and the child's own.
        nodeStatus: data(nodeOf(graph.nodes, edge.target)).nodeStatus,
        failing: false,
        color: statusColors.ready.accent,
        strokeWidth: 1.5,
        dashed: false,
      });
    }
    // The Deployment is Ready in the trace's terms; the other children carry no Ready condition and are Unknown.
    expect(byTarget[CHILDREN[0]].nodeStatus).toBe('Ready');
    expect(byTarget[CHILDREN[1]].nodeStatus).toBe('Unknown');
  });

  it('takes the worse of the two nodes it connects: failing and red to the failing Deployment, ready to the healthy children', () => {
    const graph = crossplaneMapGraph(snapshotOf(FIXTURES['failing-managed']), wrapperOf(K8S.k8s));
    const byTarget = edgeDataByTarget(graph.edges);

    expect(byTarget[CHILDREN[0]]).toMatchObject({
      status: 'failing',
      sourceStatus: 'failing',
      targetStatus: 'failing',
      nodeStatus: 'Failing',
      failing: true,
      color: '#dc2626',
      strokeWidth: 2.5,
      dashed: false,
    });
    // The edge takes the worse of its two nodes: the composite is failing through its child, so
    // the edges to the healthy children carry that failure too, while naming the child ready.
    for (const child of CHILDREN.slice(1)) {
      expect(byTarget[child]).toMatchObject({
        status: 'failing',
        sourceStatus: 'failing',
        targetStatus: 'ready',
        failing: true,
        color: '#dc2626',
        strokeWidth: 2.5,
        dashed: false,
      });
    }
    expect(byTarget[CHILDREN[0]].targetStatus).toBe('failing');
  });

  it('is missing and dashed to the absent HTTPRoute of the missing-ref fixture, and of one colour to the rest', () => {
    const graph = crossplaneMapGraph(snapshotOf(FIXTURES['missing-ref']), wrapperOf(K8S.k8s));
    const byTarget = edgeDataByTarget(graph.edges);

    // Missing ranks over the composite's own failure, so the edge is missing, dashed, in the missing colour.
    expect(byTarget[CHILDREN[1]]).toMatchObject({
      status: 'missing',
      sourceStatus: 'failing',
      targetStatus: 'missing',
      nodeStatus: 'Missing',
      failing: true,
      color: statusColors.missing.accent,
      strokeWidth: 2.5,
      dashed: true,
    });
    // The edges to the present children carry the composite's failure, in the failing colour.
    expect(byTarget[CHILDREN[0]]).toMatchObject({ status: 'failing', color: statusColors.failing.accent, dashed: false });
  });

  it('is not readable, in the error colour of a forbidden path, to a reference the user may not list', () => {
    const fixture = FIXTURES['missing-ref'];
    const snapshot = snapshotOf(fixture, new Set([CHILDREN[0]]));
    snapshot.objects = fixture.objects.filter((object) => object.kind !== 'Deployment');
    const graph = crossplaneMapGraph(snapshot, wrapperOf(K8S.k8s));

    expect(edgeDataByTarget(graph.edges)[CHILDREN[0]]).toMatchObject({
      status: 'not-readable',
      sourceStatus: 'failing',
      targetStatus: 'not-readable',
      // The worse of the composite's nine-state status and the child's Forbidden.
      nodeStatus: data(nodeOf(graph.nodes, APP)).nodeStatus,
      failing: true,
      color: statusColors['not-readable'].accent,
      strokeWidth: 2.5,
      dashed: true,
    });
    expect(data(nodeOf(graph.nodes, CHILDREN[0])).nodeStatus).toBe('Forbidden');
    // Each edge is in the colour of its own status: the forbidden path, the failing composite, the absent HTTPRoute.
    expect(new Set(graph.edges.map((edge) => edgeDataOf(edge).color))).toEqual(
      new Set([statusColors['not-readable'].accent, statusColors.failing.accent, statusColors.missing.accent])
    );
  });

  it('ranks the statuses missing over not-readable over failing over unknown over ready', () => {
    const graph = crossplaneMapGraph(snapshotOf(FIXTURES.healthy));
    const node = (id: string, status: 'missing' | 'not-readable' | 'failing' | 'unknown' | 'ready'): GraphNode => ({
      ...nodeOf(graph.nodes, APP),
      id,
      data: { ...data(nodeOf(graph.nodes, APP)), status },
    });
    const edges = statusEdges(
      [node('a', 'missing'), node('b', 'not-readable'), node('c', 'failing'), node('d', 'unknown'), node('e', 'ready')],
      [
        { id: 'ab', source: 'a', target: 'b' },
        { id: 'bc', source: 'b', target: 'c' },
        { id: 'cd', source: 'c', target: 'd' },
        { id: 'de', source: 'd', target: 'e' },
      ]
    );
    expect(edges.map((edge) => edgeDataOf(edge).status)).toEqual(['missing', 'not-readable', 'failing', 'unknown']);
    for (const status of ['missing', 'not-readable', 'failing', 'unknown', 'ready'] as const) {
      expect(edgeColor(status)).toBe(statusColors[status].accent);
    }
  });

  it('carries unknown on an edge with an end that is not a node of the graph, and keeps the data the edge had', () => {
    const edges = statusEdges([], [{ id: 'x->y', source: 'x', target: 'y', data: { label: 'owns' } }]);

    expect(edgeDataOf(edges[0])).toMatchObject({ label: 'owns', status: 'unknown', failing: false });
  });
});

describe('filterFailingPaths', () => {
  it('keeps the composite and its failing Deployment of the failing-managed fixture, and drops the healthy children', () => {
    const graph = crossplaneMapGraph(snapshotOf(FIXTURES['failing-managed']), wrapperOf(K8S.k8s));
    const before = JSON.stringify(graph.nodes.map((node) => node.data));

    const focused = filterFailingPaths(graph);

    expect(JSON.stringify(graph.nodes.map((node) => node.data))).toBe(before);
    expect(labelled(focused.nodes)).toEqual(['App/demo-app', 'Deployment/demo-app']);
    expect(linked(focused.edges)).toEqual([[APP, CHILDREN[0]]]);
    expect(focused.nodes).toEqual(graph.nodes.slice(0, 2));
  });

  it('keeps only the composite and the absent HTTPRoute of the missing-ref fixture', () => {
    const focused = filterFailingPaths(crossplaneMapGraph(snapshotOf(FIXTURES['missing-ref']), wrapperOf(K8S.k8s)));

    expect(labelled(focused.nodes)).toEqual(['App/demo-app', 'HTTPRoute/demo-app']);
    expect(linked(focused.edges)).toEqual([[APP, CHILDREN[1]]]);
  });

  it('gives an empty graph for the healthy fixture, where nothing fails', () => {
    const focused = filterFailingPaths(crossplaneMapGraph(snapshotOf(FIXTURES.healthy), wrapperOf(K8S.k8s)));

    expect(focused).toEqual({ nodes: [], edges: [] });
  });

  it('drops a healthy composite whole, beside one that fails, and keeps the way down to a failure nested under a healthy child', () => {
    // A tree of three levels: the composite, a healthy child and a failing grandchild under it.
    const node = (id: string, status: string): GraphNode => ({
      id,
      label: id,
      status: 'success',
      data: { ...data(nodeOf(crossplaneMapGraph(snapshotOf(FIXTURES.healthy)).nodes, APP)), status },
    });
    const graph = {
      nodes: [node('ok-root', 'ready'), node('ok-child', 'ready'), node('root', 'failing'), node('child', 'ready'), node('leaf', 'missing'), node('stray', 'ready')],
      edges: [
        { id: 'a', source: 'ok-root', target: 'ok-child' },
        { id: 'b', source: 'root', target: 'child' },
        { id: 'c', source: 'child', target: 'leaf' },
        { id: 'd', source: 'child', target: 'stray' },
      ],
    };

    const focused = filterFailingPaths(graph);

    expect(focused.nodes.map((candidate) => candidate.id)).toEqual(['root', 'child', 'leaf']);
    expect(focused.edges.map((edge) => edge.id)).toEqual(['b', 'c']);
    expect(graph.nodes).toHaveLength(6);
  });
});

describe('the failing-paths source', () => {
  function failingPathsGraphFor(fixture: Fixture) {
    const source = createCrossplaneMapSource({ ApiProxy: fakeApiProxy(serving(clusterAnswers(fixture))), K8s: K8S.k8s }, { failingPathsOnly: true });
    const { result } = renderHook(() => source.useData());
    return result;
  }

  it('draws the failing paths only: the composite and its failing Deployment, nothing of the healthy children', async () => {
    const result = failingPathsGraphFor(FIXTURES['failing-managed']);

    await waitFor(() => expect(result.current).not.toBeNull());
    expect(labelled(result.current?.nodes ?? [])).toEqual(['App/demo-app', 'Deployment/demo-app']);
    expect(linked(result.current?.edges ?? [])).toEqual([[APP, CHILDREN[0]]]);
    expect(edgeDataOf(result.current?.edges?.[0] ?? { id: '', source: '', target: '' })).toMatchObject({ status: 'failing', failing: true });
  });

  it('draws an empty graph for a healthy cluster', async () => {
    const result = failingPathsGraphFor(FIXTURES.healthy);

    await waitFor(() => expect(result.current).not.toBeNull());
    expect(result.current).toEqual({ nodes: [], edges: [] });
  });
});

describe('the glance', () => {
  function glanceOf(graph: { nodes: GraphNode[] }, id: string): string {
    return renderToStaticMarkup(CrossplaneGlance({ node: nodeOf(graph.nodes, id) }) as ReactElement);
  }

  it('shows the Ready and Synced conditions of the node and the one-line root cause of its subtree', () => {
    const graph = crossplaneMapGraph(snapshotOf(FIXTURES['failing-managed']), wrapperOf(K8S.k8s));

    const html = glanceOf(graph, APP);

    expect(html).toContain('Ready');
    expect(html).toContain('False');
    expect(html).toContain('Synced');
    expect(html).toContain('Root cause');
    expect(html).toContain('Deployment/demo-app');
    expect(html).toContain('Failed to pull image');
    expect(rootCauseSummary(data(nodeOf(graph.nodes, APP)))).toBe('Deployment/demo-app: Failed to pull image "ghcr.io/example/demo-app:v9.9.9": not found');
  });

  it('says none for a condition the object does not have, and shows no root cause on a healthy node', () => {
    const graph = crossplaneMapGraph(snapshotOf(FIXTURES.healthy), wrapperOf(K8S.k8s));

    const html = glanceOf(graph, CHILDREN[3]);

    expect(html).toContain('Ready');
    expect(html).toContain('none');
    expect(html).not.toContain('Root cause');
    expect(rootCauseSummary(data(nodeOf(graph.nodes, CHILDREN[3])))).toBeUndefined();
  });

  it('is registered as a glance of the SDK\'s shape, and answers null for a node that is not one of this plugin\'s', () => {
    const library = fakePluginLibrary();
    const glance = registerCrossplaneGlance(library);

    expect(glance).toBe(library.glances[0]);
    expect(glance).toMatchObject({ id: GLANCE_ID } satisfies Pick<Glance, 'id'>);
    expect(glance && renderToStaticMarkup(glance.component({ node: { id: 'pod', label: 'pod', data: { kind: 'Pod' } } }))).toBe('');
    expect(glance && renderToStaticMarkup(glance.component({ node: { id: 'pod', label: 'pod' } }))).toBe('');
  });
});

describe('the kind icons of the discovered kinds', () => {
  it('names every composite kind, and every managed resource kind of a Crossplane group, once each and composites first', () => {
    const snapshot = snapshotOf(FIXTURES.healthy);
    const instance: K8sObject = { apiVersion: 'ec2.aws.upbound.io/v1beta1', kind: 'Instance', metadata: { name: 'demo-app' } };
    const bucket: K8sObject = { apiVersion: 'bucket.azure.crossplane.io/v1beta1', kind: 'Bucket', metadata: { name: 'demo-app-2' } };
    const composition: K8sObject = { apiVersion: 'apiextensions.crossplane.io/v1', kind: 'Composition', metadata: { name: 'demo' } };
    const provider: K8sObject = { apiVersion: 'pkg.crossplane.io/v1', kind: 'Provider', metadata: { name: 'upbound' } };
    snapshot.objects = [...snapshot.objects, instance, bucket, composition, provider];

    expect(discoveredCrossplaneKinds(snapshot)).toEqual([
      { kind: 'App', apiGroup: 'platform.example.io' },
      // The managed resource kinds follow, in the order of the snapshot's objects.
      { kind: 'Instance', apiGroup: 'ec2.aws.upbound.io' },
      { kind: 'Bucket', apiGroup: 'bucket.azure.crossplane.io' },
      { kind: 'Composition', apiGroup: 'apiextensions.crossplane.io' },
      { kind: 'Provider', apiGroup: 'pkg.crossplane.io' },
    ]);
    expect(isManagedResourceGroup('apps')).toBe(false);
    expect(isManagedResourceGroup('crossplane.io')).toBe(true);
  });

  it('registers the icon under `apiGroup/kind`, as Headlamp matches it, and not twice for a kind', () => {
    const registered: [string, IconDefinition, string | undefined][] = [];
    const registerKindIcon = ((kind: string, definition: IconDefinition, apiGroup?: string) => {
      registered.push([kind, definition, apiGroup]);
    }) satisfies NonNullable<MapSourceLibrary['registerKindIcon']>;
    const definition: IconDefinition = { icon: 'the Crossplane logo' };
    const keys = discoveredCrossplaneKinds(snapshotOf(FIXTURES.healthy));

    const registeredKinds = new Set<string>();
    expect(registerKindIcons(registerKindIcon, definition, keys, registeredKinds)).toBe(1);
    // The kinds a second load discovers again are not registered twice.
    expect(registerKindIcons(registerKindIcon, definition, [...keys, ...keys], registeredKinds)).toBe(0);

    expect(registered).toEqual([['App', definition, 'platform.example.io']]);
  });

  it('are registered by the map source, once per kind, as the graph loads, and not in a Headlamp without registerKindIcon', async () => {
    const library = fakePluginLibrary();
    const { registerKindIcon } = library;
    const source = createCrossplaneMapSource({ ApiProxy: fakeApiProxy(serving(clusterAnswers(FIXTURES.healthy))), registerKindIcon });
    const { result, rerender } = renderHook(() => source.useData());

    await waitFor(() => expect(result.current).not.toBeNull());
    rerender();
    await waitFor(() => expect(result.current).not.toBeNull());

    expect(library.kindIcons).toHaveLength(1);
    expect(library.kindIcons[0].slice(0, 1)).toEqual(['App']);
    expect(library.kindIcons[0][2]).toBe('platform.example.io');

    const plain = createCrossplaneMapSource({ ApiProxy: fakeApiProxy(serving(clusterAnswers(FIXTURES.healthy))) });
    const { result: without } = renderHook(() => plain.useData());
    await waitFor(() => expect(without.current).not.toBeNull());
    expect(library.kindIcons).toHaveLength(1);
  });
});
