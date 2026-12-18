// @vitest-environment node
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import * as React from 'react';
import * as ReactJSX from 'react/jsx-runtime';
import { renderToStaticMarkup } from 'react-dom/server';
import * as ReactRouter from 'react-router-dom';
import * as MuiMaterial from '@mui/material';
import * as MuiMaterialStyles from '@mui/material/styles';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { build } from 'vite';
import type { Headlamp } from '@kinvolk/headlamp-plugin/lib';
import packageJson from '../package.json';
import type { MapSource } from './headlamp-ext.d';
import type { CrossplaneTracePlugin } from './index';
import { FAILING_PATHS_SOURCE_ID, FAILING_PATHS_SOURCE_LABEL, MAP_SOURCE_ID, MAP_SOURCE_LABEL } from './integrations/map';
import {
  FALLBACK_SIDEBAR_ICON,
  SIDEBAR_ICON,
  SIDEBAR_ICON_DATA,
  SIDEBAR_NAME,
  type HeadlampIconifyIconData,
  type HeadlampRoute,
  type HeadlampSidebarEntry,
} from './xr/headlamp';
import { TRACE_ROUTE } from './xr/rows';

/**
 * Builds `dist/main.js` with the Vite config `npm run build` uses, the one
 * `@kinvolk/headlamp-plugin` ships, and loads it the way Headlamp does: it
 * runs the bundle once as a plain script in a page where `pluginLib` is a
 * global, which hands the plugin to `Headlamp.registerPlugin`; Headlamp then
 * calls the plugin's `initialize()` once, and never calls into the bundle
 * again.
 */

/** The id the entrypoint registers the plugin under. */
const PLUGIN_ID = 'headlamp-crossplane-trace';

/** The Vite config of `@kinvolk/headlamp-plugin`, which `npm run build` runs. */
const VITE_CONFIG = 'node_modules/@kinvolk/headlamp-plugin/config/vite.config.mjs';

/** What `npm run build` writes, by file name. */
interface Dist {
  /** `main.js`: the bundle. */
  main: string;
  /** Every file of `dist/`: the bundle alone, as `headlamp-plugin build` writes it. */
  files: string[];
}

/**
 * Builds with the config `npm run build` uses, into a temporary directory.
 * `headlamp-plugin build` sets `NODE_ENV=production` first, which makes the
 * Vite React plugin externalise the production JSX runtime as
 * `pluginLib.ReactJSX`; the test process runs with `NODE_ENV=test`.
 */
async function buildDist(): Promise<Dist> {
  const outDir = mkdtempSync(join(tmpdir(), 'headlamp-crossplane-trace-'));
  const nodeEnv = process.env.NODE_ENV;
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  process.env.NODE_ENV = 'production';
  try {
    await build({ configFile: VITE_CONFIG, logLevel: 'silent', build: { outDir, emptyOutDir: true } });
    return { main: readFileSync(join(outDir, 'main.js'), 'utf8'), files: readdirSync(outDir) };
  } finally {
    process.env.NODE_ENV = nodeEnv;
    log.mockRestore();
    rmSync(outDir, { recursive: true, force: true });
  }
}

/**
 * A Headlamp library that records what is registered and answers no cluster
 * request. Its `React`, `ReactJSX` and `ReactRouter` are the ones the test
 * hands it, as Headlamp hands a plugin its own copies, and its
 * `Headlamp.registerPlugin` files the plugins the bundle hands it under their
 * id, as Headlamp's page does. Its `registerMapSource` takes a Headlamp
 * `MapSource`, and it has `Iconify.addIcon` only when `iconify` asks for it: a
 * Headlamp without it gets the fallback sidebar icon.
 */
function fakeHeadlamp(react: ReactNamespace, options: { iconify?: 'addIcon' | 'no-addIcon' } = {}) {
  const sidebar: HeadlampSidebarEntry[] = [];
  const routes: HeadlampRoute[] = [];
  const mapSources: MapSource[] = [];
  const icons: [name: string, data: HeadlampIconifyIconData][] = [];
  const plugins = new Map<string, CrossplaneTracePlugin>();
  const withAddIcon = options.iconify === 'addIcon';
  const lib = {
    Headlamp: {
      registerPlugin(pluginId: string, plugin: CrossplaneTracePlugin) {
        plugins.set(pluginId, plugin);
      },
    } satisfies Pick<typeof Headlamp, 'registerPlugin'>,
    registerSidebarEntry: (entry: HeadlampSidebarEntry) => sidebar.push(entry),
    registerRoute: (route: HeadlampRoute) => routes.push(route),
    registerMapSource: (source: MapSource) => mapSources.push(source),
    ApiProxy: { request: async () => ({ items: [] }) },
    React: react,
    ReactJSX,
    ReactRouter,
    // The MUI components the list is built from, as Headlamp's build exposes them to plugins.
    MuiMaterial: { ...MuiMaterial, styles: MuiMaterialStyles },
    ...(withAddIcon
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
  return { lib, sidebar, routes, mapSources, icons, plugins, withAddIcon };
}

/** A `pluginLib.React`: the React object Headlamp's build exposes, whatever its shape. */
type ReactNamespace = Record<string, unknown>;

/**
 * React as the raw namespace object, with `createElement`, `useState` and the
 * other exports directly on it and no `default` member.
 */
function rawReact(): ReactNamespace {
  return Object.fromEntries(Object.entries(React).filter(([name]) => name !== 'default'));
}

/** The shapes of `pluginLib.React` a Headlamp build may expose. */
const REACT_SHAPES: [string, () => ReactNamespace][] = [
  ['a raw React namespace without a default export', rawReact],
  ['an ES module namespace with a default export and the React exports beside it', () => ({ __esModule: true, ...React, ...rawReact() })],
];

type FakeHeadlamp = ReturnType<typeof fakeHeadlamp>;

/**
 * Evaluates the bundle the way Headlamp loads a plugin: as a plain script in
 * a page whose only global is `pluginLib`. There is no CommonJS `module`, no
 * `require` and no AMD `define`, so the bundle's UMD wrapper takes its global
 * branch. `URLSearchParams` is the one other global a browser page has that
 * the list reads (its filters live in the URL query) and a bare V8 context
 * lacks. Returns the page's global object.
 */
function loadAsHeadlamp(source: string, pluginLib: unknown) {
  const context: Record<string, unknown> = { pluginLib, URLSearchParams };
  runInNewContext(source, context);
  return context;
}

function expectRegisteredOnce(headlamp: FakeHeadlamp) {
  expect(headlamp.sidebar.map((entry) => entry.label)).toEqual(['Crossplane']);
  // The Crossplane logo where the library offered `Iconify.addIcon`, the fallback icon where it did not.
  expect(headlamp.sidebar.map((entry) => entry.icon)).toEqual([headlamp.withAddIcon ? SIDEBAR_ICON : FALLBACK_SIDEBAR_ICON]);
  expect(headlamp.icons).toEqual(headlamp.withAddIcon ? [[SIDEBAR_ICON, SIDEBAR_ICON_DATA]] : []);
  expect(headlamp.routes.map((route) => route.path)).toEqual(['/crossplane', TRACE_ROUTE]);
  // The complete source, and beside it the opt-in one that draws the failing paths only.
  expect(headlamp.mapSources.map((source) => [source.id, source.label, typeof source.useData])).toEqual([
    [MAP_SOURCE_ID, MAP_SOURCE_LABEL, 'function'],
    [FAILING_PATHS_SOURCE_ID, FAILING_PATHS_SOURCE_LABEL, 'function'],
  ]);
  for (const source of headlamp.mapSources) {
    expect(source).not.toHaveProperty('name');
    expect(source).not.toHaveProperty('load');
  }
}

/** The plugin the bundle handed to Headlamp, as the page's `registerPlugin` filed it. */
function heldPlugin(headlamp: FakeHeadlamp): CrossplaneTracePlugin {
  const plugin = headlamp.plugins.get(PLUGIN_ID);
  if (!plugin) {
    throw new Error(`The page holds no plugin named ${PLUGIN_ID}.`);
  }
  return plugin;
}

/** Renders a component the bundle registered, as React Router renders a route: under a router, since the list's filters live in the URL. */
function render(component: HeadlampRoute['component'], props: { match?: { params: Record<string, string> } } = {}) {
  const { MemoryRouter } = ReactRouter;
  return renderToStaticMarkup(React.createElement(MemoryRouter, null, React.createElement(component, props)));
}

/** Renders a component the bundle registered on the route Headlamp registered it at, under React Router as Headlamp renders it. */
function renderOnRoute(component: HeadlampRoute['component'], path: string, route: string) {
  const { MemoryRouter, Route } = ReactRouter;
  return renderToStaticMarkup(React.createElement(MemoryRouter, { initialEntries: [path] }, React.createElement(Route, { path: route, component })));
}

/** What `npm run build` wrote, shared by the tests below so that it is built once. */
let dist: Dist = { main: '', files: [] };

beforeAll(async () => {
  dist = await buildDist();
}, 30_000);

describe('dist/main.js', () => {

  it('is the only file of dist/, and is one script that takes React and Headlamp from pluginLib and requires nothing', () => {
    expect(dist.files).toEqual(['main.js']);
    // A UMD module, as `@kinvolk/headlamp-plugin` builds it. Its CommonJS branch names
    // `require`, but Headlamp's page has no `module` to make it take that branch.
    expect(dist.main).toMatch(/^\(function\(/);
    expect(dist.main).toContain('pluginLib.ReactJSX');
    expect(dist.main).toContain('pluginLib.React');
    // The plugin registers through Headlamp, and reads its route through Headlamp's React Router.
    // Rollup names `pluginLib` once in the UMD wrapper and refers to it through a local inside the bundle.
    expect(dist.main).toMatch(/\bpluginLib\.ReactRouter\b/);
    expect(dist.main).toContain('.Headlamp.registerPlugin(');
    // React is read from `pluginLib.React` itself, never through a `default` it may not have.
    expect(dist.main).not.toMatch(/pluginLib\.React\.default/);
  });

  it('hands Headlamp one plugin when it is evaluated, with no module system and nobody calling the bundle, and registers everything once Headlamp initializes it', () => {
    const headlamp = fakeHeadlamp(rawReact());
    const page = loadAsHeadlamp(dist.main, headlamp.lib);

    expect(runInNewContext('typeof module', page)).toBe('undefined');
    expect(runInNewContext('typeof require', page)).toBe('undefined');
    expect(runInNewContext('typeof define', page)).toBe('undefined');
    expect([...headlamp.plugins.keys()]).toEqual([PLUGIN_ID]);
    // Nothing is registered before Headlamp calls initialize(): the sidebar entry, the routes and the map source are Headlamp's to start.
    expect(headlamp.sidebar).toEqual([]);
    expect(headlamp.routes).toEqual([]);
    expect(headlamp.mapSources).toEqual([]);

    heldPlugin(headlamp).initialize();
    expectRegisteredOnce(headlamp);
    expect(headlamp.routes.map((route) => route.exact)).toEqual([true, undefined]);
    expect(headlamp.routes.every((route) => route.sidebar === SIDEBAR_NAME)).toBe(true);
  });

  it('keeps one plugin on a page that evaluates the bundle twice, which registers everything once', () => {
    const headlamp = fakeHeadlamp(rawReact());
    loadAsHeadlamp(dist.main, headlamp.lib);
    loadAsHeadlamp(dist.main, headlamp.lib);

    expect(headlamp.plugins.size).toBe(1);
    heldPlugin(headlamp).initialize();
    expectRegisteredOnce(headlamp);
  });

  it('registers nothing, without throwing, when Headlamp has no library to register with', () => {
    const headlamp = fakeHeadlamp(rawReact());
    const noHeadlamp = { ...headlamp.lib, registerSidebarEntry: undefined, registerRoute: undefined };
    expect(() => loadAsHeadlamp(dist.main, noHeadlamp)).not.toThrow();
    expect(() => heldPlugin(headlamp).initialize()).not.toThrow();
    expect(headlamp.sidebar).toEqual([]);
    expect(headlamp.routes).toEqual([]);
    expect(headlamp.mapSources).toEqual([]);
  });

  it('carries the Crossplane logo in the bundle: it registers it with Iconify.addIcon, and nothing is fetched for it', () => {
    const headlamp = fakeHeadlamp(rawReact(), { iconify: 'addIcon' });
    loadAsHeadlamp(dist.main, headlamp.lib);
    heldPlugin(headlamp).initialize();

    // The logo's paths are in the bundle itself: nothing is fetched for the icon.
    expect(dist.main).toContain(SIDEBAR_ICON);
    expect(dist.main).toContain('M471.22288,669.71789V790.45608');
    expect(dist.main).not.toContain('api.iconify.design');
    expect(headlamp.icons).toEqual([[SIDEBAR_ICON, SIDEBAR_ICON_DATA]]);
    const [name, data] = headlamp.icons[0];
    expect(name).toBe('crossplane:logo');
    expect(data.width).toBe(900);
    expect(data.height).toBe(900);
    expect(data.body).toMatch(/^<g fill="currentColor">.*<\/g>$/);
    expect(headlamp.sidebar.map((entry) => entry.icon)).toEqual([SIDEBAR_ICON]);
  });

  it.each([
    ['no Iconify', undefined],
    ['an Iconify without addIcon', 'no-addIcon'],
  ] as const)('names the fallback icon of a Headlamp with %s, and registers no icon', (_, iconify) => {
    const headlamp = fakeHeadlamp(rawReact(), { iconify });
    loadAsHeadlamp(dist.main, headlamp.lib);
    heldPlugin(headlamp).initialize();

    expect(headlamp.icons).toEqual([]);
    expect(headlamp.sidebar.map((entry) => entry.icon)).toEqual([FALLBACK_SIDEBAR_ICON]);
    expect(headlamp.sidebar.map((entry) => entry.icon)).toEqual(['mdi:sitemap-outline']);
    expect(headlamp.routes.map((route) => route.path)).toEqual(['/crossplane', TRACE_ROUTE]);
    expect(headlamp.mapSources.map((source) => source.id)).toEqual([MAP_SOURCE_ID, FAILING_PATHS_SOURCE_ID]);
  });

  describe.each(REACT_SHAPES)('when Headlamp evaluates it as a script and pluginLib.React is %s', (_, react) => {
    it('hands Headlamp the plugin, which registers the sidebar entry, the routes and the map source once Headlamp initializes it', () => {
      const headlamp = fakeHeadlamp(react());
      loadAsHeadlamp(dist.main, headlamp.lib);

      heldPlugin(headlamp).initialize();
      expectRegisteredOnce(headlamp);
    });

    it('renders the list and the trace page it registered, the trace page reading its route from React Router', () => {
      const headlamp = fakeHeadlamp(react());
      loadAsHeadlamp(dist.main, headlamp.lib);
      heldPlugin(headlamp).initialize();
      const [list, trace] = headlamp.routes.map((route) => route.component);
      if (!list || !trace) {
        throw new Error('The bundle registered no list and trace component.');
      }

      // No request has been answered yet, so both pages show that they are loading.
      expect(render(list)).toContain('Loading composite resources');
      expect(render(list)).toContain('<table');
      // Headlamp renders the route under its React Router, which gives the page its route parameters.
      expect(renderOnRoute(trace, '/crossplane', '/crossplane')).toContain('open a composite resource');
      expect(
        renderOnRoute(trace, '/crossplane/trace/platform.example.io/v1alpha1/App/demo/demo-app', TRACE_ROUTE)
      ).toContain('Loading the trace of App demo-app');
    });
  });
});

describe('package.json', () => {
  it('declares the Headlamp plugin toolchain Headlamp checks the plugin against, and no runtime dependency', () => {
    // `headlamp-plugin package` ships this file next to main.js; Headlamp reads the range
    // before it runs the bundle. React comes from `pluginLib`, so nothing runs from node_modules.
    expect(packageJson.devDependencies['@kinvolk/headlamp-plugin']).toMatch(/^\^0\.14\./);
    expect(packageJson).not.toHaveProperty('dependencies');
    expect(packageJson.devDependencies.react).toMatch(/^\^18\./);
    expect(packageJson.devDependencies['react-dom']).toMatch(/^\^18\./);
  });
});
