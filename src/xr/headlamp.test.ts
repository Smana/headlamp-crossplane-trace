import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter, Route } from 'react-router-dom';
import { afterEach, afterAll, describe, expect, it, vi } from 'vitest';
import {
  CLUSTER_SCOPE,
  clusterPath,
  currentCluster,
  describeError,
  httpStatus,
  FALLBACK_SIDEBAR_ICON,
  headlampClusterReader,
  headlampPluginLib,
  LIST_PATH,
  registerPlugin,
  SIDEBAR_ICON,
  SIDEBAR_ICON_DATA,
  SIDEBAR_NAME,
  traceRouteOf,
  traceRouteParams,
  traceTargetOf,
  useTraceRouteMatch,
  type HeadlampApiProxy,
  type HeadlampIconifyIconData,
  type HeadlampRoute,
  type HeadlampRouteProps,
  type HeadlampSidebarEntry,
} from './headlamp';
import { traceRoute, TRACE_ROUTE } from './rows';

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

  it('gives each item the apiVersion and kind its List leaves out, without changing the body', async () => {
    const bare = { metadata: { name: 'bare' } };
    const typed = { apiVersion: 'apps/v1', kind: 'Deployment', metadata: { name: 'typed' } };
    const deployments = { apiVersion: 'apps/v1', kind: 'DeploymentList', items: [bare, typed] };
    const services = { kind: 'ServiceList', items: [{ metadata: { name: 's' } }] };
    const proxy = fakeApiProxy({
      '/apis/apps/v1': DEPLOYMENTS,
      '/apis/apps/v1/deployments': deployments,
      '/api/v1': SERVICES,
      '/api/v1/namespaces/demo/services': services,
    });
    const reader = headlampClusterReader(proxy);

    expect(await reader.list('apps', 'v1', 'Deployment')).toEqual([
      { apiVersion: 'apps/v1', kind: 'Deployment', metadata: { name: 'bare' } },
      typed,
    ]);
    expect(await reader.list('', 'v1', 'Service', 'demo')).toEqual([
      { apiVersion: 'v1', kind: 'Service', metadata: { name: 's' } },
    ]);
    // The items are copied: the list body is left as the API sent it.
    expect(deployments.items[0]).toBe(bare);
    expect(services.items[0]).toEqual({ metadata: { name: 's' } });
  });

  it('resolves to an empty list for a body without items', async () => {
    const proxy = fakeApiProxy({ '/api/v1': SERVICES, '/api/v1/services': { kind: 'ServiceList' } });
    expect(await headlampClusterReader(proxy).list('', 'v1', 'Service')).toEqual([]);
  });
});

describe('currentCluster', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('is the cluster Headlamp reports for the page', () => {
    expect(currentCluster({ getCluster: () => 'prod' }, '/c/other/crossplane')).toBe('prod');
    expect(currentCluster({ getCluster: () => undefined })).toBeUndefined();
    expect(currentCluster(undefined, '/crossplane')).toBeUndefined();
  });

  it('comes from the /c/<cluster>/ of the page path when Headlamp gives no cluster', () => {
    expect(currentCluster(undefined, '/c/prod/crossplane')).toBe('prod');
    expect(currentCluster(undefined, '/c/prod')).toBe('prod');
    expect(currentCluster({ getCluster: () => '' }, '/c/prod/crossplane/trace/g/v1/App/demo/a')).toBe('prod');
  });
});

describe('clusterPath', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('puts /c/<cluster> in front of a path the plugin navigates to', () => {
    expect(clusterPath({ Utils: { getCluster: () => 'prod' } }, LIST_PATH)).toBe('/c/prod/crossplane');
    expect(clusterPath({ Utils: { getCluster: () => 'prod' } }, '/crossplane/trace/g/v1/App/demo/a')).toBe(
      '/c/prod/crossplane/trace/g/v1/App/demo/a'
    );
  });

  it('reads the cluster from the page path when the library has no Utils', () => {
    vi.stubGlobal('window', { location: { pathname: '/c/prod/crossplane' } });
    expect(clusterPath({}, LIST_PATH)).toBe('/c/prod/crossplane');
  });

  it('leaves the path as it is when no cluster is selected', () => {
    expect(clusterPath({ Utils: { getCluster: () => undefined } }, LIST_PATH)).toBe('/crossplane');
    expect(clusterPath({}, LIST_PATH)).toBe('/crossplane');
  });
});

describe('traceRouteParams', () => {
  const params = { group: 'platform.example.io', version: 'v1alpha1', kind: 'App', namespace: 'demo', name: 'demo-app' };

  it('prefers what useParams() gave, then the match the route was rendered with', () => {
    expect(traceRouteParams(params, { ...params, name: 'from-match' }, '/crossplane')).toEqual(params);
    expect(traceRouteParams(undefined, params, '/crossplane')).toEqual(params);
  });

  it('moves on to the next source when one leaves a parameter out', () => {
    const partial = { ...params, name: undefined };
    expect(traceRouteParams(partial, params, '/crossplane')).toEqual(params);
    expect(traceRouteParams({}, {}, '/c/prod/crossplane/trace/platform.example.io/v1alpha1/App/demo/demo-app')).toEqual(params);
    expect(traceRouteParams({}, {}, '/crossplane/trace/platform.example.io/v1alpha1/App/demo/demo-app')).toEqual(params);
  });

  it('decodes the segments of the page path the way React Router decodes route parameters', () => {
    expect(traceRouteParams(undefined, undefined, '/crossplane/trace/g/v1/App/demo/a%20b')).toEqual({
      group: 'g',
      version: 'v1',
      kind: 'App',
      namespace: 'demo',
      name: 'a b',
    });
    // Not valid percent-encoding: kept as spelled, for the not-found message to name.
    expect(traceRouteParams(undefined, undefined, '/crossplane/trace/g/v1/App/demo/a%20%zz')?.name).toBe('a%20%zz');
  });

  it('is undefined when no source names a composite resource', () => {
    expect(traceRouteParams(undefined, undefined, '/c/prod/crossplane')).toBeUndefined();
    expect(traceRouteParams(undefined, undefined, '/c/prod/crossplane/trace/g/v1/App/demo')).toBeUndefined();
    expect(traceRouteParams(undefined, undefined, '/crossplane/trace/g/v1/App/demo/a/extra')).toBeUndefined();
    expect(traceRouteParams({}, {}, undefined)).toBeUndefined();
  });
});

describe('traceRouteOf', () => {
  const namespaced = { apiVersion: 'platform.example.io/v1alpha1', kind: 'App', namespace: 'demo', name: 'demo-app' };
  const cluster = { ...namespaced, namespace: '' };

  it('is the trace route of a Namespaced composite, unchanged', () => {
    expect(traceRouteOf(namespaced)).toBe('/crossplane/trace/platform.example.io/v1alpha1/App/demo/demo-app');
    expect(traceRouteOf(namespaced)).toBe(traceRoute(namespaced));
  });

  it("spells the namespace slot of a Cluster composite's route as _cluster, which is no namespace's name", () => {
    expect(traceRouteOf(cluster)).toBe(`/crossplane/trace/platform.example.io/v1alpha1/App/${CLUSTER_SCOPE}/demo-app`);
    expect(CLUSTER_SCOPE).toBe('_cluster');
    // An empty segment would not match TRACE_ROUTE's `:namespace`, and Headlamp would answer with its 404 page.
    expect(traceRouteOf(cluster)).not.toContain('//');
    expect(traceRoute(cluster)).toContain('//');
  });
});

describe('traceTargetOf', () => {
  const params = { group: 'platform.example.io', version: 'v1alpha1', kind: 'App', namespace: 'demo', name: 'demo-app' };
  const namespaced = { apiVersion: 'platform.example.io/v1alpha1', kind: 'App', name: 'demo-app', namespace: 'demo' };
  const cluster = { apiVersion: 'platform.example.io/v1alpha1', kind: 'App', name: 'demo-app' };

  it('names the composite resource of the five route parameters as useTrace reads it', () => {
    expect(traceTargetOf(params)).toEqual(namespaced);
  });

  it("names a Cluster composite without a namespace, from the route's _cluster or from a missing or empty one", () => {
    expect(traceTargetOf({ ...params, namespace: CLUSTER_SCOPE })).toEqual(cluster);
    expect(traceTargetOf({ ...params, namespace: '' })).toEqual(cluster);
    const { namespace: omitted, ...withoutNamespace } = params;
    expect(omitted).toBe('demo');
    expect(traceTargetOf(withoutNamespace)).toEqual(cluster);
    // No namespace key at all, not an empty one: `useTrace` reads the object cluster-wide.
    expect(traceTargetOf({ ...params, namespace: CLUSTER_SCOPE })).not.toHaveProperty('namespace');
  });

  it('spells the apiVersion of a kind in the core group without a group', () => {
    expect(traceTargetOf({ group: '', version: 'v1', kind: 'ConfigMap', namespace: 'demo', name: 'settings' })).toEqual({
      apiVersion: 'v1',
      kind: 'ConfigMap',
      name: 'settings',
      namespace: 'demo',
    });
  });

  it('is null unless a kind and a name are named', () => {
    expect(traceTargetOf(undefined)).toBeNull();
    expect(traceTargetOf({})).toBeNull();
    expect(traceTargetOf({ ...params, name: '' })).toBeNull();
    expect(traceTargetOf({ ...params, kind: undefined })).toBeNull();
    expect(traceTargetOf({ ...params, version: undefined })).toBeNull();
  });

  it('round-trips with traceRouteOf and traceRouteParams: the route of a composite names it back', () => {
    const targets: Array<{ apiVersion: string; kind: string; name: string; namespace?: string }> = [namespaced, cluster];
    for (const target of targets) {
      const route = traceRouteOf({ ...target, namespace: target.namespace ?? '' });
      expect(traceTargetOf(traceRouteParams(undefined, undefined, `/c/prod${route}`))).toEqual(target);
    }
  });
});

describe('useTraceRouteMatch', () => {
  const params = { group: 'platform.example.io', version: 'v1alpha1', kind: 'App', namespace: 'demo', name: 'demo-app' };

  /** The `match` the hook gives the component React Router renders on `route` at `path`, under a router as Headlamp renders it. */
  function matchOn(path: string, route: string = TRACE_ROUTE): HeadlampRouteProps['match'] {
    let match: HeadlampRouteProps['match'] | undefined;
    function Probe() {
      match = useTraceRouteMatch();
      return null;
    }
    renderToStaticMarkup(createElement(MemoryRouter, { initialEntries: [path] }, createElement(Route, { path: route, component: Probe })));
    return match;
  }

  it("gives the route's component the parameters React Router's useParams() reads from the route, decoded by the router", () => {
    expect(matchOn('/crossplane/trace/platform.example.io/v1alpha1/App/demo/demo-app')).toEqual({ params });
    expect(matchOn('/crossplane/trace/platform.example.io/v1alpha1/App/demo/a%20b')).toEqual({ params: { ...params, name: 'a b' } });
  });

  it('gives empty parameters on a route that leaves one of the five out, so the page asks for a composite resource', () => {
    expect(matchOn('/crossplane', '/crossplane')).toEqual({ params: {} });
    expect(matchOn('/crossplane/trace/platform.example.io/v1alpha1/App', '/crossplane/trace/:group/:version/:kind')).toEqual({ params: {} });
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
  /** A library that records the sidebar entry and the routes, and `addIcon` only when `iconify` asks for it. */
  function fakeLib(iconify: 'addIcon' | 'no-addIcon' | 'undefined' = 'no-addIcon') {
    const sidebar: HeadlampSidebarEntry[] = [];
    const routes: HeadlampRoute[] = [];
    const icons: [name: string, data: HeadlampIconifyIconData][] = [];
    const lib: Parameters<typeof registerPlugin>[0] = {
      registerSidebarEntry: (entry) => sidebar.push(entry),
      registerRoute: (route) => routes.push(route),
    };
    if (iconify === 'addIcon') {
      lib.Iconify = {
        addIcon: (name, data) => {
          icons.push([name, data]);
          return true;
        },
      };
    } else if (iconify === 'no-addIcon') {
      lib.Iconify = {};
    }
    return { lib, sidebar, routes, icons };
  }

  const list = () => null;
  const trace = () => null;
  const ROUTES: [path: string, sidebar: string, component: typeof list][] = [
    ['/crossplane', 'crossplane', list],
    ['/crossplane/trace/:group/:version/:kind/:namespace/:name', 'crossplane', trace],
  ];

  it('registers the Crossplane logo with Iconify and names it as the icon of the Crossplane sidebar entry', () => {
    const headlamp = fakeLib('addIcon');
    registerPlugin(headlamp.lib, { list, trace });

    expect(headlamp.icons).toEqual([[SIDEBAR_ICON, SIDEBAR_ICON_DATA]]);
    expect(SIDEBAR_ICON).toBe('crossplane:logo');
    expect(headlamp.sidebar).toEqual([
      { parent: null, name: SIDEBAR_NAME, label: 'Crossplane', url: LIST_PATH, useClusterURL: true, icon: SIDEBAR_ICON },
    ]);
    expect(headlamp.routes.map((route) => [route.path, route.sidebar, route.component])).toEqual(ROUTES);
  });

  it.each([
    ['no Iconify', 'undefined'],
    ['an Iconify without addIcon', 'no-addIcon'],
  ] as const)('names the fallback icon, and registers no icon, when Headlamp has %s', (_, iconify) => {
    const headlamp = fakeLib(iconify);
    registerPlugin(headlamp.lib, { list, trace });

    expect(headlamp.icons).toEqual([]);
    expect(headlamp.sidebar).toEqual([
      {
        parent: null,
        name: SIDEBAR_NAME,
        label: 'Crossplane',
        url: LIST_PATH,
        useClusterURL: true,
        icon: FALLBACK_SIDEBAR_ICON,
      },
    ]);
    expect(FALLBACK_SIDEBAR_ICON).toBe('mdi:sitemap-outline');
    expect(headlamp.routes.map((route) => [route.path, route.sidebar, route.component])).toEqual(ROUTES);
  });
});

describe('the Crossplane icon data', () => {
  it('is the CNCF Crossplane logo: a 900 by 900 icon of the four paths of crossplane-icon-black.svg, filled with currentColor', () => {
    expect(SIDEBAR_ICON_DATA.width).toBe(900);
    expect(SIDEBAR_ICON_DATA.height).toBe(900);
    expect(SIDEBAR_ICON_DATA.body).toMatch(/^<g fill="currentColor">(<path d="[^"]*"\/>){4}<\/g>$/);
    // Not a fixed colour: the logo follows the sidebar's text colour, in light and dark themes.
    expect(SIDEBAR_ICON_DATA.body).not.toMatch(/#[0-9a-f]{3,8}\b/i);
  });
});
