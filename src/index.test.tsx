import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, describe, expect, it } from 'vitest';
import initialize from './index';
import type { CrossplaneMapLib } from './map/source';
import { MAP_SOURCE_NAME } from './map/source';
import type { CrossplaneMapSource } from './map/source';
import {
  FALLBACK_SIDEBAR_ICON,
  SIDEBAR_ICON,
  SIDEBAR_ICON_DATA,
  type HeadlampIconifyIconData,
  type HeadlampPluginLib,
  type HeadlampRoute,
  type HeadlampSidebarEntry,
} from './xr/headlamp';
import { TracePage } from './xr/trace';

const global = globalThis as { pluginLib?: Partial<HeadlampPluginLib & CrossplaneMapLib> };
const saved = global.pluginLib;

afterAll(() => {
  global.pluginLib = saved;
});

/**
 * A Headlamp library that records what is registered and answers no cluster
 * request. It offers `registerMapSource` only in Headlamp versions that have
 * it, and `Iconify.addIcon` only when `iconify` asks for it.
 */
function fakeHeadlamp(options: { withMap?: boolean; iconify?: 'addIcon' | 'no-addIcon' } = {}) {
  const sidebar: HeadlampSidebarEntry[] = [];
  const routes: HeadlampRoute[] = [];
  const mapSources: CrossplaneMapSource[] = [];
  const icons: [name: string, data: HeadlampIconifyIconData][] = [];
  const lib: HeadlampPluginLib = {
    registerSidebarEntry: (entry) => sidebar.push(entry),
    registerRoute: (route) => routes.push(route),
    ApiProxy: { request: async () => ({ items: [] }) },
    ...(options.withMap ? { registerMapSource: (source: CrossplaneMapSource) => mapSources.push(source) } : {}),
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

describe('initialize', () => {
  it('registers the Crossplane logo, and names it as the sidebar icon, with the list route, the trace route and the map source', () => {
    const headlamp = fakeHeadlamp({ withMap: true, iconify: 'addIcon' });
    initialize();

    expect(headlamp.icons).toEqual([[SIDEBAR_ICON, SIDEBAR_ICON_DATA]]);
    expect(headlamp.icons[0][1]).toMatchObject({ width: 900, height: 900 });
    expect(headlamp.icons[0][1].body).toContain('fill="currentColor"');
    expect(headlamp.sidebar.map((entry) => [entry.label, entry.icon])).toEqual([['Crossplane', 'crossplane:logo']]);
    expect(headlamp.routes.map((route) => route.path)).toEqual(ROUTES);
    expect(typeof headlamp.routes[0].component).toBe('function');
    expect(headlamp.mapSources.map((source) => source.name)).toEqual([MAP_SOURCE_NAME]);
    expect(typeof headlamp.mapSources[0].load).toBe('function');
  });

  it('names the fallback icon, and registers no icon, in a Headlamp without Iconify.addIcon', () => {
    const withoutIconify = fakeHeadlamp();
    initialize();
    const withoutAddIcon = fakeHeadlamp({ iconify: 'no-addIcon' });
    initialize();

    for (const headlamp of [withoutIconify, withoutAddIcon]) {
      expect(headlamp.icons).toEqual([]);
      expect(headlamp.sidebar.map((entry) => entry.icon)).toEqual([FALLBACK_SIDEBAR_ICON]);
      expect(FALLBACK_SIDEBAR_ICON).toBe('mdi:sitemap-outline');
      expect(headlamp.routes.map((route) => route.path)).toEqual(ROUTES);
    }
  });

  it('still registers the sidebar entry and the routes in a Headlamp without registerMapSource', () => {
    const headlamp = fakeHeadlamp();
    initialize();

    expect(headlamp.sidebar).toHaveLength(1);
    expect(headlamp.routes).toHaveLength(2);
  });

  it('does nothing outside Headlamp', () => {
    delete global.pluginLib;
    expect(() => initialize()).not.toThrow();
  });
});

describe('the trace route', () => {
  const route = (group: string, version: string, kind: string, namespace: string, name: string) => ({
    params: { group, version, kind, namespace, name },
  });

  it('names the composite resource it loads from the route parameters', () => {
    const markup = renderToStaticMarkup(
      <TracePage lib={fakeHeadlamp().lib} match={route('platform.example.io', 'v1alpha1', 'App', 'demo', 'demo-app')} />
    );
    expect(markup).toContain('role="status"');
    expect(markup).toContain('Loading the trace of App demo-app');
  });

  it('asks for a composite resource when the route has no parameters', () => {
    const markup = renderToStaticMarkup(<TracePage lib={fakeHeadlamp().lib} />);
    expect(markup).toContain('open a composite resource');
    expect(renderToStaticMarkup(<TracePage lib={fakeHeadlamp().lib} match={{ params: {} }} />)).toContain('open a composite resource');
  });
});
