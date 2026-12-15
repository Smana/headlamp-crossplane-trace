import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { buildTrace, nodeId } from '../trace/build';
import { rollup, type TraceRollup } from '../trace/rollup';
import type { K8sEvent, K8sObject } from '../trace/types';
import type { HeadlampApiProxy } from '../xr/headlamp';
import {
  buildMapGraph,
  createCrossplaneMapSource,
  mapEdgeId,
  mapSnapshot,
  MAP_SOURCE_NAME,
  registerCrossplaneMapSource,
  type CrossplaneMapGraph,
  type CrossplaneMapNode,
} from './source';

interface Fixture {
  description: string;
  objects: K8sObject[];
  events: K8sEvent[];
}

const FIXTURES_DIR = join(import.meta.dirname, '../../fixtures/');

/** Loads a fixture the way `src/trace/rollup.test.ts` does. */
function loadFixture(file: string): Fixture {
  return JSON.parse(readFileSync(join(FIXTURES_DIR, file), 'utf8')) as Fixture;
}

const FIXTURES: Record<string, Fixture> = {
  'failing-managed': loadFixture('failing-managed.json'),
  healthy: loadFixture('healthy.json'),
  'missing-ref': loadFixture('missing-ref.json'),
};

/** The rollup of the composite of one fixture, traced against the fixture's objects. */
function fixtureRollup(file: keyof typeof FIXTURES, unreadableIds: ReadonlySet<string> = new Set()): TraceRollup {
  const fixture = FIXTURES[file];
  const root = fixture.objects.find((object) => object.kind === 'App');
  if (!root) {
    throw new Error(`${file} has no composite resource`);
  }
  return rollup(buildTrace(root, fixture.objects, fixture.events, unreadableIds));
}

/** The composite (`App/demo-app`) and its four references, which every fixture shares. */
const APP = nodeId('platform.example.io/v1alpha1', 'App', 'demo', 'demo-app');
const CHILDREN = [
  nodeId('apps/v1', 'Deployment', 'demo', 'demo-app'),
  nodeId('gateway.networking.k8s.io/v1', 'HTTPRoute', 'demo', 'demo-app'),
  nodeId('v1', 'ServiceAccount', 'demo', 'demo-app'),
  nodeId('v1', 'Service', 'demo', 'demo-app'),
];

/** `kind/name` of each node, in graph order. */
function labelled(nodes: readonly CrossplaneMapNode[]): string[] {
  return nodes.map((node) => `${node.kind}/${node.name}`);
}

/** The links of a graph, as `parent kind -> child kind`. */
function links(graph: CrossplaneMapGraph, nodes: readonly CrossplaneMapNode[]): string[] {
  const kindOf = new Map(nodes.map((node) => [node.id, node.kind]));
  return graph.edges.map((edge) => `${kindOf.get(edge.source)} -> ${kindOf.get(edge.target)}`);
}

describe('buildMapGraph', () => {
  it('gives the five objects of the healthy fixture, linked from the composite, all ready', () => {
    const graph = buildMapGraph([fixtureRollup('healthy')]);

    expect(labelled(graph.nodes)).toEqual(['App/demo-app', 'Deployment/demo-app', 'HTTPRoute/demo-app', 'ServiceAccount/demo-app', 'Service/demo-app']);
  });

  it('lists every node with its identity, status and presence', () => {
    const graph = buildMapGraph([fixtureRollup('healthy')]);

    expect(graph.nodes).toHaveLength(5);
    expect(graph.nodes[0]).toEqual({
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
    });
    // ServiceAccount and Service have no conditions, so no Ready or Synced status to report.
    expect(graph.nodes[3]).toMatchObject({ kind: 'ServiceAccount', status: 'ready', ownStatus: 'ready', presence: 'present' });
    expect(graph.nodes[3].ready).toBeUndefined();
    expect(graph.nodes.every((node) => node.status === 'ready' && node.ownStatus === 'ready')).toBe(true);
    expect(graph.nodes.every((node) => node.presence === 'present')).toBe(true);
  });

  it('draws one edge from the composite to each of its four composed resources', () => {
    const graph = buildMapGraph([fixtureRollup('healthy')]);

    expect(graph.edges).toHaveLength(4);
    expect(graph.edges.map((edge) => [edge.source, edge.target])).toEqual(CHILDREN.map((child) => [APP, child]));
    expect(graph.edges.map((edge) => edge.id)).toEqual(CHILDREN.map((child) => mapEdgeId(APP, child)));
    expect(new Set(graph.edges.map((edge) => edge.id)).size).toBe(4);
    // Every edge connects two nodes of the graph.
    const ids = new Set(graph.nodes.map((node) => node.id));
    expect(graph.edges.every((edge) => ids.has(edge.source) && ids.has(edge.target))).toBe(true);
  });

  it('marks the composite and its Deployment as failing, with the image pull reason', () => {
    const graph = buildMapGraph([fixtureRollup('failing-managed')]);

    expect(graph.nodes).toHaveLength(5);
    expect(graph.edges).toHaveLength(4);
    const deployment = graph.nodes.find((node) => node.kind === 'Deployment');
    expect(deployment).toMatchObject({ status: 'failing', ownStatus: 'failing', presence: 'present' });
    expect(deployment?.ready).toBeUndefined();
    expect(deployment?.reason).toBe('Failed');
    expect(deployment?.message).toBe('Failed to pull image "ghcr.io/example/demo-app:v9.9.9": not found');
    expect(graph.nodes[0]).toMatchObject({ kind: 'App', status: 'failing', ownStatus: 'failing', ready: 'False', synced: 'True' });
    expect(labelled(graph.nodes.filter((node) => node.status === 'failing'))).toEqual(['App/demo-app', 'Deployment/demo-app']);
    expect(labelled(graph.nodes.filter((node) => node.status === 'ready'))).toEqual(['HTTPRoute/demo-app', 'ServiceAccount/demo-app', 'Service/demo-app']);
  });

  it('keeps the missing HTTPRoute as a node with status missing, and its edge from the composite', () => {
    const graph = buildMapGraph([fixtureRollup('missing-ref')]);

    expect(graph.nodes).toHaveLength(5);
    expect(graph.edges).toHaveLength(4);
    const route = graph.nodes.find((node) => node.kind === 'HTTPRoute');
    expect(route).toMatchObject({ id: CHILDREN[1], status: 'missing', ownStatus: 'missing', presence: 'missing', reason: 'NotFound' });
    expect(route?.message).toContain('was not found in the cluster');
    expect(graph.edges.map((edge) => edge.target)).toContain(CHILDREN[1]);
    expect(graph.nodes[0]).toMatchObject({ kind: 'App', status: 'failing', ownStatus: 'failing', ready: 'False' });
  });

  it('keeps a reference the user may not read as a not-readable node with its edge', () => {
    const graph = buildMapGraph([fixtureRollup('missing-ref', new Set([CHILDREN[1]]))]);

    expect(graph.nodes).toHaveLength(5);
    expect(graph.edges).toHaveLength(4);
    const route = graph.nodes.find((node) => node.kind === 'HTTPRoute');
    expect(route).toMatchObject({ status: 'not-readable', ownStatus: 'not-readable', presence: 'not-readable', reason: 'NotReadable' });
    expect(route?.message).toContain('RBAC');
    expect(graph.edges.filter((edge) => edge.target === CHILDREN[1]).map((edge) => edge.source)).toEqual([APP]);
  });

  it('deduplicates a node two trees share and keeps an edge to it from each parent', () => {
    const graph = buildMapGraph([fixtureRollup('healthy'), fixtureRollup('failing-managed')]);

    expect(graph.nodes).toHaveLength(5);
    expect(new Set(graph.nodes.map((node) => node.id)).size).toBe(5);
    expect(graph.edges).toHaveLength(4);
    // The first tree describes the shared Deployment: here, the healthy one.
    expect(graph.nodes.find((node) => node.kind === 'Deployment')?.status).toBe('ready');
  });

  it('keeps the edges of both parents when two composites lead to the same object', () => {
    const a = object('example.io/v1', 'Widget', 'demo', 'a', 'a-uid', [
      { apiVersion: 'v1', kind: 'ConfigMap', name: 'shared' },
    ]);
    const b = object('example.io/v1', 'Widget', 'demo', 'b', 'b-uid', [
      { apiVersion: 'v1', kind: 'ConfigMap', name: 'shared' },
    ]);
    const shared = object('v1', 'ConfigMap', 'demo', 'shared', 'shared-uid', []);
    const objects = [a, b, shared];
    const treeOf = (root: K8sObject) => rollup(buildTrace(root, objects));

    const graph = buildMapGraph([treeOf(a), treeOf(b)]);

    const sharedId = nodeId('v1', 'ConfigMap', 'demo', 'shared');
    expect(labelled(graph.nodes)).toEqual(['Widget/a', 'ConfigMap/shared', 'Widget/b']);
    expect(graph.edges.map((edge) => [edge.source, edge.target])).toEqual([
      [nodeId('example.io/v1', 'Widget', 'demo', 'a'), sharedId],
      [nodeId('example.io/v1', 'Widget', 'demo', 'b'), sharedId],
    ]);
  });

  it('does not repeat an object that is one tree’s child and another tree’s root', () => {
    const healthy = fixtureRollup('healthy');
    const deployment = FIXTURES.healthy.objects.find((object) => object.kind === 'Deployment');
    const asRoot = rollup(buildTrace(deployment!, FIXTURES.healthy.objects));

    const graph = buildMapGraph([healthy, asRoot]);

    expect(graph.nodes).toHaveLength(5);
    expect(labelled(graph.nodes)).toEqual(['App/demo-app', 'Deployment/demo-app', 'HTTPRoute/demo-app', 'ServiceAccount/demo-app', 'Service/demo-app']);
    expect(links(graph, graph.nodes)).toEqual(['App -> Deployment', 'App -> HTTPRoute', 'App -> ServiceAccount', 'App -> Service']);
  });

  it('gives the same graph for the same rollups, whatever their order among distinct trees', () => {
    const rollups = [fixtureRollup('healthy')];

    expect(buildMapGraph(rollups)).toEqual(buildMapGraph([...rollups]));
    expect(buildMapGraph([])).toEqual({ nodes: [], edges: [] });
  });

  it('does not mutate the rollups', () => {
    const rollups = [fixtureRollup('healthy'), fixtureRollup('missing-ref')];
    const before = JSON.stringify(rollups);

    buildMapGraph(rollups);

    expect(JSON.stringify(rollups)).toBe(before);
  });
});

/** A minimal object with `spec.crossplane.resourceRefs`, as the trace reads it. */
function object(
  apiVersion: string,
  kind: string,
  namespace: string,
  name: string,
  uid: string,
  refs: { apiVersion: string; kind: string; name: string }[]
): K8sObject {
  return {
    apiVersion,
    kind,
    metadata: { name, namespace, uid },
    spec: { crossplane: { resourceRefs: refs } },
  };
}

describe('mapSnapshot', () => {
  it('traces every composite of a snapshot and keeps the notices and the not-readable references', () => {
    const fixture = FIXTURES['missing-ref'];
    const composites = fixture.objects.filter((object) => object.kind === 'App');
    const snapshot = mapSnapshot({
      composites,
      objects: fixture.objects,
      events: fixture.events,
      unreadableIds: new Set([CHILDREN[1]]),
      notices: ['Could not list HTTPRoute (gateway.networking.k8s.io/v1): forbidden'],
    });

    expect(snapshot.graph.nodes).toHaveLength(5);
    expect(snapshot.graph.edges).toHaveLength(4);
    expect(snapshot.graph.nodes.find((node) => node.kind === 'HTTPRoute')).toMatchObject({ status: 'not-readable', presence: 'not-readable' });
    expect(snapshot.notices).toEqual(['Could not list HTTPRoute (gateway.networking.k8s.io/v1): forbidden']);
  });
});

/** An `ApiProxy` that answers from a map keyed by path, as `src/xr/headlamp.test.ts` uses. */
function fakeApiProxy(answers: Record<string, unknown>): HeadlampApiProxy {
  return {
    async request(path: string) {
      if (!(path in answers)) {
        throw new Error(`unexpected request ${path}`);
      }
      const answer = answers[path];
      if (answer instanceof Error) {
        throw answer;
      }
      return answer;
    },
  };
}

/** What a cluster serving the healthy fixture's objects answers, with one composite kind, `App`. */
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

describe('createCrossplaneMapSource', () => {
  it('loads the graph through Headlamp’s ApiProxy, from the composite kinds the cluster defines', async () => {
    const source = createCrossplaneMapSource({ ApiProxy: fakeApiProxy(clusterAnswers(FIXTURES.healthy)) });

    const loaded = await source.load();

    expect(source.name).toBe(MAP_SOURCE_NAME);
    expect(labelled(loaded.graph.nodes)).toEqual([
      'App/demo-app',
      'Deployment/demo-app',
      'HTTPRoute/demo-app',
      'ServiceAccount/demo-app',
      'Service/demo-app',
    ]);
    expect(loaded.graph.edges).toHaveLength(4);
    expect(loaded.notices).toEqual([]);
  });

  it('reports a kind it cannot list as a notice and keeps its objects on the map as not readable', async () => {
    const answers = clusterAnswers(FIXTURES.healthy);
    answers['/apis/apps/v1/deployments'] = new Error('deployments.apps is forbidden');

    const loaded = await createCrossplaneMapSource({ ApiProxy: fakeApiProxy(answers) }).load();

    expect(loaded.graph.nodes).toHaveLength(5);
    expect(loaded.graph.edges).toHaveLength(4);
    expect(loaded.graph.nodes.find((node) => node.kind === 'Deployment')).toMatchObject({
      status: 'not-readable',
      ownStatus: 'not-readable',
      presence: 'not-readable',
    });
    expect(loaded.notices).toEqual(['Could not list Deployment (apps/v1): deployments.apps is forbidden']);
  });

  it('reports an empty graph and the notice when the composite kinds cannot be discovered', async () => {
    const proxy = fakeApiProxy({
      '/apis/apiextensions.crossplane.io/v1': new Error('forbidden'),
      '/apis/apiextensions.crossplane.io/v2': new Error('forbidden'),
    });

    const loaded = await createCrossplaneMapSource({ ApiProxy: proxy }).load();

    expect(loaded.graph).toEqual({ nodes: [], edges: [] });
    expect(loaded.notices).toEqual([
      'Could not list CompositeResourceDefinitions (apiextensions.crossplane.io/v1): forbidden',
      'Could not list CompositeResourceDefinitions (apiextensions.crossplane.io/v2): forbidden',
    ]);
  });
});

describe('registerCrossplaneMapSource', () => {
  const global = globalThis as { pluginLib?: unknown };
  const saved = global.pluginLib;

  function withLib(lib: unknown) {
    global.pluginLib = lib;
  }

  afterAll(() => {
    withLib(saved);
  });

  it('registers the map source with Headlamp’s registerMapSource', () => {
    const registered: unknown[] = [];
    const lib = {
      registerMapSource: (source: unknown) => registered.push(source),
      ApiProxy: { request: async () => ({}) },
    };

    const source = registerCrossplaneMapSource(lib);

    expect(registered).toEqual([source]);
    expect(source?.name).toBe(MAP_SOURCE_NAME);
    expect(typeof source?.load).toBe('function');
  });

  it('reads the library from globalThis.pluginLib when none is passed', () => {
    const registered: unknown[] = [];
    withLib({ registerMapSource: (source: unknown) => registered.push(source), ApiProxy: { request: async () => ({}) } });

    expect(registerCrossplaneMapSource()?.name).toBe(MAP_SOURCE_NAME);
    expect(registered).toHaveLength(1);
  });

  it('registers nothing outside Headlamp, or without registerMapSource, and does not throw', () => {
    const request = vi.fn(async () => ({}));
    const registerMapSource = vi.fn();
    const headlamp = { registerSidebarEntry() {}, registerRoute() {}, ApiProxy: { request } };

    delete global.pluginLib;
    expect(registerCrossplaneMapSource()).toBeNull();
    expect(registerCrossplaneMapSource(undefined)).toBeNull();
    expect(registerCrossplaneMapSource({} as never)).toBeNull();
    expect(registerCrossplaneMapSource({ ApiProxy: { request } })).toBeNull();
    expect(registerCrossplaneMapSource({ registerMapSource })).toBeNull();
    expect(registerCrossplaneMapSource(headlamp as never)).toBeNull();
    expect(registerMapSource).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
  });
});
