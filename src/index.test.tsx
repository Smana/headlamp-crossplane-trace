import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, describe, expect, it } from 'vitest';
import initialize, { TracePlaceholder } from './index';
import type { HeadlampPluginLib, HeadlampRoute, HeadlampSidebarEntry } from './xr/headlamp';

const global = globalThis as { pluginLib?: Partial<HeadlampPluginLib> };
const saved = global.pluginLib;

afterAll(() => {
  global.pluginLib = saved;
});


/** A Headlamp library that records what is registered. */
function fakeHeadlamp() {
  const sidebar: HeadlampSidebarEntry[] = [];
  const routes: HeadlampRoute[] = [];
  global.pluginLib = {
    registerSidebarEntry: (entry) => sidebar.push(entry),
    registerRoute: (route) => routes.push(route),
    ApiProxy: { request: async () => ({ items: [] }) },
  };
  return { sidebar, routes };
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

describe('TracePlaceholder', () => {
  it('names the traced object from the route parameters', () => {
    const markup = renderToStaticMarkup(
      <TracePlaceholder
        match={{ params: { group: 'platform.example.io', version: 'v1alpha1', kind: 'App', namespace: 'demo', name: 'demo-app' } }}
      />
    );
    expect(markup).toContain('App demo-app');
    expect(markup).toContain('demo');
    expect(markup).toContain('platform.example.io/v1alpha1');
  });

  it('renders without route parameters', () => {
    expect(renderToStaticMarkup(<TracePlaceholder />)).toContain('trace view arrives in a later slice');
  });
});
