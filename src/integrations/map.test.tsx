import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { renderToStaticMarkup } from 'react-dom/server';
import { act, renderHook, waitFor } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import type { GraphEdge, GraphNode, GraphNodeStatus } from '@kinvolk/headlamp-plugin/lib/components/resourceMap/graph/graphModel';
import type { MapSource } from '../headlamp-ext.d';
import { nodeId } from '../trace/build';
import type { K8sEvent, K8sObject } from '../trace/types';
import type { ClusterSnapshot } from '../xr/loader';
import { mapEdgeId } from '../map/source';
import { fakeApiProxy, fakePluginLibrary, withoutRegisterFunctions, type FakeApiResponse, type FakePluginLibrary } from '../testing/headlamp-fakes';
import {
  createCrossplaneMapSource,
  crossplaneMapGraph,
  graphNodeStatus,
  loadCrossplaneMapSnapshot,
  MAP_SOURCE_ID,
  MAP_SOURCE_LABEL,
  registerCrossplaneMapSource,
  type CrossplaneGraphNodeData,
} from './map';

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

/** A map source that is registered, as `registerCrossplaneMapSource` returns one. */
function registered(library: FakePluginLibrary): MapSource {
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

describe('crossplaneMapGraph', () => {
  it('gives the healthy fixture five success nodes, each carrying its cluster object, linked from the composite', () => {
    const fixture = FIXTURES.healthy;
    const before = JSON.stringify(fixture.objects);

    const graph = crossplaneMapGraph(snapshotOf(fixture));

    expect(JSON.stringify(fixture.objects)).toBe(before);
    expect(labelled(graph.nodes)).toEqual(['App/demo-app', 'Deployment/demo-app', 'HTTPRoute/demo-app', 'ServiceAccount/demo-app', 'Service/demo-app']);
    expect(graph.nodes.map((node) => node.status)).toEqual(['success', 'success', 'success', 'success', 'success']);
    // Each node opens its own object: the `kubeObject` is the object of the snapshot, as the API returned it.
    expect(graph.nodes.map((node) => [node.id, node.kubeObject])).toEqual([
      [APP, fixture.objects[0]],
      [CHILDREN[0], fixture.objects[1]],
      [CHILDREN[1], fixture.objects[2]],
      [CHILDREN[2], fixture.objects[3]],
      [CHILDREN[3], fixture.objects[4]],
    ]);
    expect(nodeOf(graph.nodes, CHILDREN[1]).kubeObject).toMatchObject({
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
    const graph = crossplaneMapGraph(snapshotOf(FIXTURES.healthy));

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
    const graph = crossplaneMapGraph(snapshotOf(FIXTURES['failing-managed']));

    const statuses: [string, GraphNodeStatus | undefined][] = graph.nodes.map((node) => [`${node.subtitle}/${node.label}`, node.status]);
    expect(statuses).toEqual([
      ['App/demo-app', 'error'],
      ['Deployment/demo-app', 'error'],
      ['HTTPRoute/demo-app', 'success'],
      ['ServiceAccount/demo-app', 'success'],
      ['Service/demo-app', 'success'],
    ]);
    const deployment = nodeOf(graph.nodes, CHILDREN[0]);
    expect(deployment.kubeObject).toMatchObject({ kind: 'Deployment', metadata: { name: 'demo-app' } });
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
    const graph = crossplaneMapGraph(snapshotOf(FIXTURES['missing-ref']));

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
    const graph = crossplaneMapGraph(snapshot);

    const deployment = nodeOf(graph.nodes, CHILDREN[0]);
    expect(deployment.status).toBe('error');
    expect(deployment).not.toHaveProperty('kubeObject');
    expect(data(deployment)).toMatchObject({ presence: 'not-readable', status: 'not-readable', nodeStatus: 'Forbidden' });
  });

  it('gives an empty graph for a snapshot without composites', () => {
    expect(crossplaneMapGraph({ composites: [], objects: [], events: [], unreadableIds: new Set(), notices: [] })).toEqual({ nodes: [], edges: [] });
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
  it('registers one source of the shape Headlamp loads, { id, label, icon, useData }, and not { name, load }', () => {
    const library = fakePluginLibrary();

    const source = registered(library);

    expect(library.mapSources).toEqual([source]);
    expect(source).toMatchObject({ id: MAP_SOURCE_ID, label: MAP_SOURCE_LABEL });
    expect(MAP_SOURCE_ID).toBe('crossplane');
    expect(MAP_SOURCE_LABEL).toBe('Crossplane');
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
});

describe('the map source data', () => {
  it('loads nothing until the map asks for the data, then loads the graph once through ApiProxy', async () => {
    const proxy = fakeApiProxy(serving(clusterAnswers(FIXTURES.healthy)));
    const source = createCrossplaneMapSource({ ApiProxy: proxy });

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
    expect(graph.nodes?.every((node) => node.kubeObject !== undefined)).toBe(true);
    expect(graph.edges).toHaveLength(4);
    // The composites were listed once: the one list request of the composite kind.
    expect(proxy.paths.filter((path) => path === '/apis/platform.example.io/v1alpha1/apps')).toHaveLength(1);
    // The graph is the one of the snapshot of the same cluster.
    expect(graph).toEqual(crossplaneMapGraph(await loadCrossplaneMapSnapshot(fakeApiProxy(serving(clusterAnswers(FIXTURES.healthy))))));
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
