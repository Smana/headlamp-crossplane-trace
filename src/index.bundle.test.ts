// @vitest-environment node
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import * as React from 'react';
import * as ReactJSX from 'react/jsx-runtime';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { build } from 'vite';
import packageJson from '../package.json';
import { MAP_SOURCE_NAME, type CrossplaneMapSource } from './map/source';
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
 * global, and never calls into the bundle afterwards.
 */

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
 * request. Its `React` is the one the test hands it, as Headlamp hands a
 * plugin its own copy. It has `Iconify.addIcon` only when `iconify` asks for
 * it: a Headlamp without it gets the fallback sidebar icon.
 */
function fakeHeadlamp(react: ReactNamespace, options: { iconify?: 'addIcon' | 'no-addIcon' } = {}) {
  const sidebar: HeadlampSidebarEntry[] = [];
  const routes: HeadlampRoute[] = [];
  const mapSources: CrossplaneMapSource[] = [];
  const icons: [name: string, data: HeadlampIconifyIconData][] = [];
  const withAddIcon = options.iconify === 'addIcon';
  const lib = {
    registerSidebarEntry: (entry: HeadlampSidebarEntry) => sidebar.push(entry),
    registerRoute: (route: HeadlampRoute) => routes.push(route),
    registerMapSource: (source: CrossplaneMapSource) => mapSources.push(source),
    ApiProxy: { request: async () => ({ items: [] }) },
    React: react,
    ReactJSX,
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
  return { lib, sidebar, routes, mapSources, icons, withAddIcon };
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

type Headlamp = ReturnType<typeof fakeHeadlamp>;

/**
 * Evaluates the bundle the way Headlamp loads a plugin: as a plain script in
 * a page whose only global is `pluginLib`. There is no CommonJS `module`, no
 * `require` and no AMD `define`, so the bundle's UMD wrapper takes its global
 * branch. Returns the page's global object.
 */
function loadAsHeadlamp(source: string, pluginLib: unknown) {
  const context: Record<string, unknown> = { pluginLib };
  runInNewContext(source, context);
  return context;
}

function expectRegisteredOnce(headlamp: Headlamp) {
  expect(headlamp.sidebar.map((entry) => entry.label)).toEqual(['Crossplane']);
  // The Crossplane logo where the library offered `Iconify.addIcon`, the fallback icon where it did not.
  expect(headlamp.sidebar.map((entry) => entry.icon)).toEqual([headlamp.withAddIcon ? SIDEBAR_ICON : FALLBACK_SIDEBAR_ICON]);
  expect(headlamp.icons).toEqual(headlamp.withAddIcon ? [[SIDEBAR_ICON, SIDEBAR_ICON_DATA]] : []);
  expect(headlamp.routes.map((route) => route.path)).toEqual(['/crossplane', TRACE_ROUTE]);
  expect(headlamp.mapSources.map((source) => source.name)).toEqual([MAP_SOURCE_NAME]);
}

/** Renders a component the bundle registered, as React Router renders a route. */
function render(component: HeadlampRoute['component'], props: { match?: { params: Record<string, string> } } = {}) {
  return renderToStaticMarkup(React.createElement(component, props));
}

/** What `npm run build` wrote, shared by the tests below so that it is built once. */
let dist: Dist = { main: '', files: [] };

beforeAll(async () => {
  dist = await buildDist();
}, 30_000);

describe('dist/main.js', () => {

  it('is the only file of dist/, and is one script that takes React from pluginLib and requires nothing', () => {
    expect(dist.files).toEqual(['main.js']);
    // A UMD module, as `@kinvolk/headlamp-plugin` builds it. Its CommonJS branch names
    // `require`, but Headlamp's page has no `module` to make it take that branch.
    expect(dist.main).toMatch(/^\(function\(/);
    expect(dist.main).toContain('pluginLib.ReactJSX');
    expect(dist.main).toContain('pluginLib.React');
    // React is read from `pluginLib.React` itself, never through a `default` it may not have.
    expect(dist.main).not.toMatch(/pluginLib\.React\.default/);
  });

  it('registers the sidebar entry, the routes and the map source when Headlamp evaluates it, with no module system and nobody calling the bundle', () => {
    const headlamp = fakeHeadlamp(rawReact());
    const page = loadAsHeadlamp(dist.main, headlamp.lib);

    expect(runInNewContext('typeof module', page)).toBe('undefined');
    expect(runInNewContext('typeof require', page)).toBe('undefined');
    expect(runInNewContext('typeof define', page)).toBe('undefined');
    expectRegisteredOnce(headlamp);
    expect(headlamp.routes.map((route) => route.exact)).toEqual([true, undefined]);
    expect(headlamp.routes.every((route) => route.sidebar === SIDEBAR_NAME)).toBe(true);
  });

  it('leaves initialize as the bundle global, and registers nothing more when it is called again', () => {
    const headlamp = fakeHeadlamp(rawReact());
    const page = loadAsHeadlamp(dist.main, headlamp.lib);
    expectRegisteredOnce(headlamp);
    // The bundle is a UMD module of its default export, so the global is `initialize` itself.
    expect(typeof page.main).toBe('function');
    (page.main as () => void)();
    expectRegisteredOnce(headlamp);
  });

  it('registers nothing, without throwing, when the page has no library to register with', () => {
    const headlamp = fakeHeadlamp(rawReact());
    const noHeadlamp = { ...headlamp.lib, registerSidebarEntry: undefined, registerRoute: undefined };
    expect(() => loadAsHeadlamp(dist.main, noHeadlamp)).not.toThrow();
    expect(headlamp.sidebar).toEqual([]);
    expect(headlamp.routes).toEqual([]);
    expect(headlamp.mapSources).toEqual([]);
  });

  it('carries the Crossplane logo in the bundle: it registers it with Iconify.addIcon, and nothing is fetched for it', () => {
    const headlamp = fakeHeadlamp(rawReact(), { iconify: 'addIcon' });
    loadAsHeadlamp(dist.main, headlamp.lib);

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

    expect(headlamp.icons).toEqual([]);
    expect(headlamp.sidebar.map((entry) => entry.icon)).toEqual([FALLBACK_SIDEBAR_ICON]);
    expect(headlamp.sidebar.map((entry) => entry.icon)).toEqual(['mdi:sitemap-outline']);
    expect(headlamp.routes.map((route) => route.path)).toEqual(['/crossplane', TRACE_ROUTE]);
    expect(headlamp.mapSources.map((source) => source.name)).toEqual([MAP_SOURCE_NAME]);
  });

  describe.each(REACT_SHAPES)('when Headlamp evaluates it as a script and pluginLib.React is %s', (_, react) => {
    it('registers immediately, with no module and nobody calling initialize', () => {
      const headlamp = fakeHeadlamp(react());
      loadAsHeadlamp(dist.main, headlamp.lib);

      expectRegisteredOnce(headlamp);
    });

    it('renders the list and the trace page it registered', () => {
      const headlamp = fakeHeadlamp(react());
      loadAsHeadlamp(dist.main, headlamp.lib);
      const [list, trace] = headlamp.routes.map((route) => route.component);
      if (!list || !trace) {
        throw new Error('The bundle registered no list and trace component.');
      }

      // No request has been answered yet, so both pages show that they are loading.
      expect(render(list)).toContain('Loading composite resources');
      expect(render(list)).toContain('<table');
      expect(render(trace)).toContain('open a composite resource');
      expect(
        render(trace, { match: { params: { group: 'platform.example.io', version: 'v1alpha1', kind: 'App', namespace: 'demo', name: 'demo-app' } } })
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
