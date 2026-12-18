import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter, Route } from 'react-router-dom';
import { afterAll, describe, expect, it, vi } from 'vitest';
import type { Headlamp } from '@kinvolk/headlamp-plugin/lib';
import { CrossplaneTracePlugin, PLUGIN_ID } from './index';
import type { FakePluginLibrary } from './testing/headlamp-fakes';
import { FAILING_PATHS_SOURCE_ID, FAILING_PATHS_SOURCE_LABEL, MAP_SOURCE_ID, MAP_SOURCE_LABEL } from './integrations/map';
import {
  FALLBACK_SIDEBAR_ICON,
  SIDEBAR_ICON,
  SIDEBAR_ICON_DATA,
  type HeadlampIconifyIconData,
  type HeadlampPluginLib,
  type HeadlampRoute,
  type HeadlampSidebarEntry,
} from './xr/headlamp';
import { TRACE_ROUTE } from './xr/rows';
import { TracePage } from './xr/trace';

/** The plugins Headlamp's page holds, by id: where the fake of `Headlamp.registerPlugin` files them. */
const page = vi.hoisted(() => ({ plugins: new Map<string, CrossplaneTracePlugin>() }));

/**
 * The entrypoint registers through `Headlamp.registerPlugin` from
 * `@kinvolk/headlamp-plugin/lib`. The SDK's module needs a browser (its store
 * reads `localStorage`), so the test replaces it with the one member the
 * entrypoint uses, shaped like the SDK's.
 */
vi.mock('@kinvolk/headlamp-plugin/lib', () => ({
  Headlamp: {
    registerPlugin(pluginId: string, plugin: CrossplaneTracePlugin) {
      page.plugins.set(pluginId, plugin);
    },
  } satisfies Pick<typeof Headlamp, 'registerPlugin'>,
}));

const global = globalThis as { pluginLib?: Partial<HeadlampPluginLib & Pick<FakePluginLibrary, 'registerMapSource'>> };
const saved = global.pluginLib;

afterAll(() => {
  global.pluginLib = saved;
});

/**
 * A Headlamp library that records what is registered and answers no cluster
 * request. It offers `registerMapSource` only in Headlamp versions that have
 * it, taking a Headlamp `MapSource` as the typed fake of `src/testing/headlamp-fakes.tsx`
 * does, and `Iconify.addIcon` only when `iconify` asks for it.
 */
function fakeHeadlamp(options: { withMap?: boolean; iconify?: 'addIcon' | 'no-addIcon' } = {}) {
  const sidebar: HeadlampSidebarEntry[] = [];
  const routes: HeadlampRoute[] = [];
  const mapSources: Parameters<FakePluginLibrary['registerMapSource']>[0][] = [];
  const icons: [name: string, data: HeadlampIconifyIconData][] = [];
  const lib: HeadlampPluginLib = {
    registerSidebarEntry: (entry) => sidebar.push(entry),
    registerRoute: (route) => routes.push(route),
    ApiProxy: { request: async () => ({ items: [] }) },
    ...(options.withMap ? { registerMapSource: (source: Parameters<FakePluginLibrary['registerMapSource']>[0]) => mapSources.push(source) } : {}),
    ...(options.iconify === 'addIcon'
      ? {
          Iconify: {
            addIcon: (name: string, data: HeadlampIconifyIconData) => {
              icons.push([name, data]);
              return true;
            },
          },
        }
      : options.iconify === 'no-addIcon'
        ? { Iconify: {} }
        : {}),
  };
  global.pluginLib = lib;
  return { lib, sidebar, routes, mapSources, icons };
}

const ROUTES = ['/crossplane', '/crossplane/trace/:group/:version/:kind/:namespace/:name'];

/** The plugin the entrypoint handed to Headlamp, as Headlamp's page holds it. */
function heldPlugin(): CrossplaneTracePlugin {
  const plugin = page.plugins.get(PLUGIN_ID);
  if (!plugin) {
    throw new Error(`Headlamp's page holds no plugin named ${PLUGIN_ID}.`);
  }
  return plugin;
}

describe('the plugin entrypoint', () => {
  it('hands Headlamp one plugin, under the id it is known by', () => {
    expect([...page.plugins.keys()]).toEqual([PLUGIN_ID]);
    expect(PLUGIN_ID).toBe('headlamp-crossplane-trace');
  });

  it('registers the Crossplane logo, and names it as the sidebar icon, with the list route, the trace route and the map source, when Headlamp initializes it', () => {
    const headlamp = fakeHeadlamp({ withMap: true, iconify: 'addIcon' });
    heldPlugin().initialize();

    expect(headlamp.icons).toEqual([[SIDEBAR_ICON, SIDEBAR_ICON_DATA]]);
    expect(headlamp.icons[0][1]).toMatchObject({ width: 900, height: 900 });
    expect(headlamp.icons[0][1].body).toContain('fill="currentColor"');
    expect(headlamp.sidebar.map((entry) => [entry.label, entry.icon])).toEqual([['Crossplane', 'crossplane:logo']]);
    expect(headlamp.routes.map((route) => route.path)).toEqual(ROUTES);
    expect(typeof headlamp.routes[0].component).toBe('function');
    // The complete source, and beside it the opt-in one that draws the failing paths only.
    expect(headlamp.mapSources).toHaveLength(2);
    expect(headlamp.mapSources[0]).toMatchObject({ id: MAP_SOURCE_ID, label: MAP_SOURCE_LABEL });
    expect(headlamp.mapSources[1]).toMatchObject({ id: FAILING_PATHS_SOURCE_ID, label: FAILING_PATHS_SOURCE_LABEL });
    expect(MAP_SOURCE_ID).toBe('crossplane');
    expect(MAP_SOURCE_LABEL).toBe('Crossplane');
    expect(FAILING_PATHS_SOURCE_ID).toBe('crossplane-failing-paths');
    expect(FAILING_PATHS_SOURCE_LABEL).toBe('Crossplane (failing paths only)');
    for (const source of headlamp.mapSources) {
      // Headlamp's `GraphSources.tsx` loads `{ id, label, useData }` and skips a source without `useData`.
      expect(typeof source.useData).toBe('function');
      expect(source).not.toHaveProperty('name');
      expect(source).not.toHaveProperty('load');
      // The source's icon is the Crossplane logo the sidebar entry shows.
      expect(renderToStaticMarkup(source.icon)).toContain('fill="currentColor"');
    }
  });

  it('names the fallback icon, and registers no icon, in a Headlamp without Iconify.addIcon', () => {
    const withoutIconify = fakeHeadlamp();
    heldPlugin().initialize();
    const withoutAddIcon = fakeHeadlamp({ iconify: 'no-addIcon' });
    heldPlugin().initialize();

    for (const headlamp of [withoutIconify, withoutAddIcon]) {
      expect(headlamp.icons).toEqual([]);
      expect(headlamp.sidebar.map((entry) => entry.icon)).toEqual([FALLBACK_SIDEBAR_ICON]);
      expect(FALLBACK_SIDEBAR_ICON).toBe('mdi:sitemap-outline');
      expect(headlamp.routes.map((route) => route.path)).toEqual(ROUTES);
    }
  });

  it('still registers the sidebar entry and the routes in a Headlamp without registerMapSource', () => {
    const headlamp = fakeHeadlamp();
    heldPlugin().initialize();

    expect(headlamp.sidebar).toHaveLength(1);
    expect(headlamp.routes).toHaveLength(2);
    expect(headlamp.mapSources).toEqual([]);
  });

  it('registers nothing, without throwing, when Headlamp has no library to register with', () => {
    delete global.pluginLib;
    expect(() => heldPlugin().initialize()).not.toThrow();
  });
});

describe('the trace route', () => {
  const route = (group: string, version: string, kind: string, namespace: string, name: string) => ({
    params: { group, version, kind, namespace, name },
  });
  const params = ['platform.example.io', 'v1alpha1', 'App', 'demo', 'demo-app'] as const;

  it('names the composite resource it loads from the route parameters', () => {
    const markup = renderToStaticMarkup(<TracePage lib={fakeHeadlamp().lib} match={route(...params)} />);
    expect(markup).toContain('role="status"');
    expect(markup).toContain('Loading the trace of App demo-app');
  });

  it('asks for a composite resource when the route has no parameters', () => {
    const markup = renderToStaticMarkup(<TracePage lib={fakeHeadlamp().lib} />);
    expect(markup).toContain('open a composite resource');
    expect(renderToStaticMarkup(<TracePage lib={fakeHeadlamp().lib} match={{ params: {} }} />)).toContain('open a composite resource');
  });

  it("reads the route's parameters from Headlamp's router, as React Router renders the registered route", () => {
    const headlamp = fakeHeadlamp();
    heldPlugin().initialize();
    const trace = headlamp.routes[1]?.component;
    if (!trace) {
      throw new Error('The plugin registered no trace route.');
    }

    const onTraceRoute = (
      <MemoryRouter initialEntries={[`/crossplane/trace/${params.join('/')}`]}>
        <Route path={TRACE_ROUTE} component={trace} />
      </MemoryRouter>
    );
    expect(renderToStaticMarkup(onTraceRoute)).toContain('Loading the trace of App demo-app');
    expect(
      renderToStaticMarkup(
        <MemoryRouter initialEntries={['/crossplane']}>
          <Route path="/crossplane" component={trace} />
        </MemoryRouter>
      )
    ).toContain('open a composite resource');
  });
});
