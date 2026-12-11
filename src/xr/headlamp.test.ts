import { afterAll, describe, expect, it } from 'vitest';
import {
  describeError,
  httpStatus,
  headlampClusterReader,
  headlampPluginLib,
  LIST_PATH,
  registerPlugin,
  SIDEBAR_NAME,
  type HeadlampApiProxy,
  type HeadlampRoute,
  type HeadlampSidebarEntry,
} from './headlamp';

/** An `ApiProxy.request` that answers from a map keyed by path, and records the requests. */
function fakeApiProxy(answers: Record<string, unknown>): HeadlampApiProxy & { requests: string[] } {
  const requests: string[] = [];
  return {
    requests,
    async request(path: string) {
      requests.push(path);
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

const DEPLOYMENTS = { resources: [{ name: 'deployments', kind: 'Deployment' }, { name: 'deployments/status' }] };
const SERVICES = { resources: [{ name: 'services', kind: 'Service' }] };

describe('headlampClusterReader', () => {
  it('resolves the plural of a kind with one discovery request per apiVersion, then lists the objects', async () => {
    const proxy = fakeApiProxy({
      '/apis/apps/v1': DEPLOYMENTS,
      '/apis/apps/v1/deployments': { items: [{ apiVersion: 'apps/v1', kind: 'Deployment', metadata: { name: 'd' } }] },
      '/api/v1': SERVICES,
      '/api/v1/namespaces/demo/services': { items: [{ apiVersion: 'v1', kind: 'Service', metadata: { name: 's' } }] },
    });
    const reader = headlampClusterReader(proxy);

    const deployments = await reader.list('apps', 'v1', 'Deployment');
    const services = await reader.list('', 'v1', 'Service', 'demo');

    expect(deployments.map((object) => object.metadata.name)).toEqual(['d']);
    expect(services.map((object) => object.metadata.name)).toEqual(['s']);
    expect(proxy.requests).toEqual([
      '/apis/apps/v1',
      '/apis/apps/v1/deployments',
      '/api/v1',
      '/api/v1/namespaces/demo/services',
    ]);
  });

  it('rejects, with the API reason, when the kind is not served or the user may not list it', async () => {
    const proxy = fakeApiProxy({
      '/apis/apps/v1': DEPLOYMENTS,
      '/apis/apps/v1/deployments': new Error('deployments.apps is forbidden'),
    });
    const reader = headlampClusterReader(proxy);

    await expect(reader.list('apps', 'v1', 'StatefulSet')).rejects.toThrow('does not serve a listable apps/v1 resource');
    await expect(reader.list('apps', 'v1', 'Deployment')).rejects.toThrow('forbidden');
  });

  it('reads one object below the kind\'s list path, namespaced or cluster-wide', async () => {
    const proxy = fakeApiProxy({
      '/apis/apps/v1': DEPLOYMENTS,
      '/apis/apps/v1/namespaces/demo/deployments/demo-app': { apiVersion: 'apps/v1', kind: 'Deployment', metadata: { name: 'demo-app' } },
      '/api/v1': SERVICES,
      '/api/v1/services/ingress': { apiVersion: 'v1', kind: 'Service', metadata: { name: 'ingress', namespace: 'default' } },
    });
    const reader = headlampClusterReader(proxy);

    const namespaced = await reader.get('apps', 'v1', 'Deployment', 'demo', 'demo-app');
    const clusterWide = await reader.get('', 'v1', 'Service', undefined, 'ingress');

    expect(namespaced.metadata.name).toBe('demo-app');
    expect(clusterWide.metadata.name).toBe('ingress');
    expect(proxy.requests).toEqual([
      '/apis/apps/v1',
      '/apis/apps/v1/namespaces/demo/deployments/demo-app',
      '/api/v1',
      '/api/v1/services/ingress',
    ]);
  });

  it('resolves to an empty list for a body without items', async () => {
    const proxy = fakeApiProxy({ '/api/v1': SERVICES, '/api/v1/services': { kind: 'ServiceList' } });
    expect(await headlampClusterReader(proxy).list('', 'v1', 'Service')).toEqual([]);
  });
});

describe('describeError', () => {
  it('uses the message of an error-like rejection and spells out anything else', () => {
    expect(describeError(new Error('boom'))).toBe('boom');
    expect(describeError({ status: 403, message: 'forbidden' })).toBe('forbidden');
    expect(describeError('nope')).toBe('nope');
  });
});

describe('httpStatus', () => {
  it('reads the HTTP status of a failed request from its status, code or message', () => {
    expect(httpStatus({ status: 404 })).toBe(404);
    expect(httpStatus({ code: '403' })).toBe(403);
    expect(httpStatus(new Error('toys.example.org "box" not found'))).toBe(404);
    expect(httpStatus(new Error('deployments.apps is forbidden'))).toBe(403);
    expect(httpStatus(new Error('boom'))).toBeUndefined();
    expect(httpStatus('nope')).toBeUndefined();
  });
});

describe('headlampPluginLib', () => {
  const saved = (globalThis as { pluginLib?: unknown }).pluginLib;

  function withLib(lib: unknown) {
    (globalThis as { pluginLib?: unknown }).pluginLib = lib;
  }

  it('returns null outside Headlamp, where globalThis.pluginLib is absent or incomplete', () => {
    delete (globalThis as { pluginLib?: unknown }).pluginLib;
    expect(headlampPluginLib()).toBeNull();

    withLib({ registerRoute() {} });
    expect(headlampPluginLib()).toBeNull();
  });

  it('returns the library Headlamp exposes', () => {
    const lib = { registerSidebarEntry() {}, registerRoute() {}, ApiProxy: { request: async () => ({}) } };
    withLib(lib);
    expect(headlampPluginLib()).toBe(lib);
  });

  afterAll(() => {
    withLib(saved);
  });
});

describe('registerPlugin', () => {
  it('registers the Crossplane sidebar entry, the list route and the trace route', () => {
    const sidebar: HeadlampSidebarEntry[] = [];
    const routes: HeadlampRoute[] = [];
    const list = () => null;
    const trace = () => null;
    registerPlugin(
      {
        registerSidebarEntry: (entry) => sidebar.push(entry),
        registerRoute: (route) => routes.push(route),
      },
      { list, trace }
    );

    expect(sidebar).toEqual([{ parent: null, name: SIDEBAR_NAME, label: 'Crossplane', url: LIST_PATH, useClusterURL: true }]);
    expect(routes.map((route) => [route.path, route.sidebar, route.component])).toEqual([
      ['/crossplane', 'crossplane', list],
      ['/crossplane/trace/:group/:version/:kind/:namespace/:name', 'crossplane', trace],
    ]);
  });
});
