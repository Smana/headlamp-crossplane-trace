import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, describe, expect, it } from 'vitest';
import initialize from './index';
import type { HeadlampPluginLib, HeadlampRoute, HeadlampSidebarEntry } from './xr/headlamp';
import { TracePage } from './xr/trace';

const global = globalThis as { pluginLib?: Partial<HeadlampPluginLib> };
const saved = global.pluginLib;

afterAll(() => {
  global.pluginLib = saved;
});

/** A Headlamp library that records what is registered and answers no cluster request. */
function fakeHeadlamp() {
  const sidebar: HeadlampSidebarEntry[] = [];
  const routes: HeadlampRoute[] = [];
  const lib: HeadlampPluginLib = {
    registerSidebarEntry: (entry) => sidebar.push(entry),
    registerRoute: (route) => routes.push(route),
    ApiProxy: { request: async () => ({ items: [] }) },
  };
  global.pluginLib = lib;
  return { lib, sidebar, routes };
}

describe('initialize', () => {
  it('registers the Crossplane sidebar entry, the list route and the trace route inside Headlamp', () => {
    const headlamp = fakeHeadlamp();
    initialize();

    expect(headlamp.sidebar.map((entry) => entry.label)).toEqual(['Crossplane']);
    expect(headlamp.routes.map((route) => route.path)).toEqual([
      '/crossplane',
      '/crossplane/trace/:group/:version/:kind/:namespace/:name',
    ]);
    expect(typeof headlamp.routes[0].component).toBe('function');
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
