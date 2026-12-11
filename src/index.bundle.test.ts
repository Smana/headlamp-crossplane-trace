import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeAll, describe, expect, it } from 'vitest';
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
 * Builds `dist/` with the config `npm run build` uses: it loads `main.js` the
 * ways Headlamp's loader runs a plugin's bundle and checks that each way
 * registers the plugin once, and it reads `package.json` the way Headlamp does
 * before it runs the bundle.
 */

/** What `npm run build` writes, by file name. */
interface Dist {
  /** `main.js`: the bundle. */
  main: string;
  /** `package.json`: the manifest Headlamp reads. */
  manifest: string;
}

/** Builds with the config `npm run build` uses, and returns the text of each file it wrote. */
async function buildDist(): Promise<Dist> {
  const outDir = mkdtempSync(join(tmpdir(), 'headlamp-crossplane-trace-'));
  try {
    await build({ configFile: 'vite.plugin.config.ts', logLevel: 'silent', build: { outDir, emptyOutDir: true } });
    return {
      main: readFileSync(join(outDir, 'main.js'), 'utf8'),
      manifest: readFileSync(join(outDir, 'package.json'), 'utf8'),
    };
  } finally {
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

/** A CommonJS module, as Headlamp's loader hands it to the bundle. */
interface HeadlampPlugin {
  initialize(): void;
}

interface PluginModule {
  exports: {
    /** The plugin: `initialize` is on the class and on its instances. */
    default?: (new () => HeadlampPlugin) & HeadlampPlugin;
    initialize?: () => void;
  };
}

/** Evaluates the bundle as a module that is given `pluginLib`, as Headlamp's loader does. */
function loadAsModule(source: string, pluginLib: unknown): PluginModule {
  const pluginModule: PluginModule = { exports: {} };
  const run = new Function('pluginLib', 'module', 'exports', 'require', source) as (...args: unknown[]) => void;
  run(pluginLib, pluginModule, pluginModule.exports, (name: string) => {
    throw new Error(`The bundle must not require ${name}: Headlamp hands it pluginLib.`);
  });
  return pluginModule;
}

/** Runs `test` with the library as `globalThis.pluginLib`, as it is inside Headlamp. */
function insideHeadlamp(headlamp: Headlamp, test: () => void) {
  const global = globalThis as { pluginLib?: unknown };
  const saved = global.pluginLib;
  global.pluginLib = headlamp.lib;
  try {
    test();
  } finally {
    global.pluginLib = saved;
  }
}

/**
 * Evaluates the bundle the way Headlamp v0.45+ loads a plugin in the browser:
 * as a plain script in a page where `pluginLib` is a global and there is no
 * CommonJS `module`. Returns the script's global object.
 */
function loadAsBrowserScript(source: string, pluginLib: unknown) {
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
let dist: Dist = { main: '', manifest: '' };

beforeAll(async () => {
  dist = await buildDist();
}, 30_000);

describe('dist/main.js', () => {

  it('is one script that takes React from pluginLib and requires nothing', () => {
    expect(dist.main).toMatch(/^var headlampCrossplaneTrace = /);
    expect(dist.main).toContain('pluginLib.React');
    // React is read from `pluginLib.React` itself, never through a `default` it may not have.
    expect(dist.main).not.toMatch(/pluginLib\.React\.default/);
    expect(dist.main).not.toMatch(/require\(["']/);
    expect(dist.main).not.toContain('jsx-runtime');
  });

  it('registers the sidebar entry, the routes and the map source when Headlamp calls initialize on the default export', () => {
    const headlamp = fakeHeadlamp(rawReact());
    insideHeadlamp(headlamp, () => {
      loadAsModule(dist.main, headlamp.lib).exports.default?.initialize();
    });
    expectRegisteredOnce(headlamp);
  });

  it('registers them once when Headlamp instantiates the default export first', () => {
    const headlamp = fakeHeadlamp(rawReact());
    insideHeadlamp(headlamp, () => {
      const Plugin = loadAsModule(dist.main, headlamp.lib).exports.default;
      if (!Plugin) {
        throw new Error('The bundle exports no default plugin.');
      }
      new Plugin().initialize();
    });
    expectRegisteredOnce(headlamp);
  });

  it('registers them once when Headlamp calls initialize after the bundle already registered itself', () => {
    const headlamp = fakeHeadlamp(rawReact());
    const context = loadAsBrowserScript(dist.main, headlamp.lib);
    expectRegisteredOnce(headlamp);
    // The script leaves its entry function on the global, and calling it again registers nothing more.
    (context.headlampCrossplaneTrace as () => void)();
    expectRegisteredOnce(headlamp);
  });

  it('registers nothing, without throwing, when the page has no library to register with', () => {
    const headlamp = fakeHeadlamp(rawReact());
    const noHeadlamp = { ...headlamp.lib, registerSidebarEntry: undefined, registerRoute: undefined };
    expect(() => loadAsBrowserScript(dist.main, noHeadlamp)).not.toThrow();
    expect(headlamp.sidebar).toEqual([]);
    expect(headlamp.routes).toEqual([]);
    expect(headlamp.mapSources).toEqual([]);
  });

  it('carries the Crossplane logo in the bundle: it registers it with Iconify.addIcon, and nothing is fetched for it', () => {
    const headlamp = fakeHeadlamp(rawReact(), { iconify: 'addIcon' });
    insideHeadlamp(headlamp, () => {
      loadAsModule(dist.main, headlamp.lib).exports.default?.initialize();
    });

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
    loadAsBrowserScript(dist.main, headlamp.lib);

    expect(headlamp.icons).toEqual([]);
    expect(headlamp.sidebar.map((entry) => entry.icon)).toEqual([FALLBACK_SIDEBAR_ICON]);
    expect(headlamp.sidebar.map((entry) => entry.icon)).toEqual(['mdi:sitemap-outline']);
    expect(headlamp.routes.map((route) => route.path)).toEqual(['/crossplane', TRACE_ROUTE]);
    expect(headlamp.mapSources.map((source) => source.name)).toEqual([MAP_SOURCE_NAME]);
  });

  describe.each(REACT_SHAPES)('when a browser loader evaluates it as a script and pluginLib.React is %s', (_, react) => {
    it('registers immediately, with no module and nobody calling initialize', () => {
      const headlamp = fakeHeadlamp(react());
      const context = loadAsBrowserScript(dist.main, headlamp.lib);

      expect(runInNewContext('typeof module', context)).toBe('undefined');
      expectRegisteredOnce(headlamp);
      expect(headlamp.routes.map((route) => route.exact)).toEqual([true, undefined]);
      expect(headlamp.routes.every((route) => route.sidebar === SIDEBAR_NAME)).toBe(true);
    });

    it('renders the list and the trace page it registered', () => {
      const headlamp = fakeHeadlamp(react());
      loadAsBrowserScript(dist.main, headlamp.lib);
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

describe('dist/package.json', () => {
  /** The manifest as Headlamp reads it: parsed, with unknown fields. */
  function manifest(): Record<string, unknown> {
    return JSON.parse(dist.manifest) as Record<string, unknown>;
  }

  it('is a JSON manifest that names the bundle as its entry and describes the package', () => {
    expect(manifest()).toEqual({
      name: packageJson.name,
      version: packageJson.version,
      description: packageJson.description,
      license: packageJson.license,
      main: 'main.js',
      devDependencies: { '@kinvolk/headlamp-plugin': expect.stringMatching(/^\^\d+\.\d+\.\d+/) },
    });
    expect(dist.main).not.toBe('');
  });

  it('declares the Headlamp plugin package Headlamp checks a plugin against, which the root package.json does not list', () => {
    expect(manifest().devDependencies).toEqual({ '@kinvolk/headlamp-plugin': '^0.14.0' });
    expect(packageJson.dependencies).not.toHaveProperty('@kinvolk/headlamp-plugin');
    expect(packageJson.devDependencies).not.toHaveProperty('@kinvolk/headlamp-plugin');
  });
});
