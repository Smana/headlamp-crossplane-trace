import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { beforeAll, describe, expect, it } from 'vitest';
import { build } from 'vite';
import { MAP_SOURCE_NAME, type CrossplaneMapSource } from './map/source';
import type { HeadlampRoute, HeadlampSidebarEntry } from './xr/headlamp';
import { TRACE_ROUTE } from './xr/rows';

/**
 * Loads the bundle `npm run build` writes the ways Headlamp's loader runs a
 * plugin's `main.js`, and checks that each way registers the plugin once.
 */

/** Builds the bundle with the config `npm run build` uses, and returns its text. */
async function buildBundle(): Promise<string> {
  const outDir = mkdtempSync(join(tmpdir(), 'headlamp-crossplane-trace-'));
  try {
    await build({ configFile: 'vite.plugin.config.ts', logLevel: 'silent', build: { outDir, emptyOutDir: true } });
    return readFileSync(join(outDir, 'main.js'), 'utf8');
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
}

/**
 * A Headlamp library that records what is registered and answers no cluster
 * request. Its React creates elements that are never rendered.
 */
function fakeHeadlamp() {
  const sidebar: HeadlampSidebarEntry[] = [];
  const routes: HeadlampRoute[] = [];
  const mapSources: CrossplaneMapSource[] = [];
  const lib = {
    registerSidebarEntry: (entry: HeadlampSidebarEntry) => sidebar.push(entry),
    registerRoute: (route: HeadlampRoute) => routes.push(route),
    registerMapSource: (source: CrossplaneMapSource) => mapSources.push(source),
    ApiProxy: { request: async () => ({ items: [] }) },
    React: { createElement: (type: unknown, props: unknown) => ({ type, props }) },
  };
  return { lib, sidebar, routes, mapSources };
}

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

function expectRegisteredOnce(headlamp: Headlamp) {
  expect(headlamp.sidebar.map((entry) => entry.label)).toEqual(['Crossplane']);
  expect(headlamp.routes.map((route) => route.path)).toEqual(['/crossplane', TRACE_ROUTE]);
  expect(headlamp.mapSources.map((source) => source.name)).toEqual([MAP_SOURCE_NAME]);
}

describe('dist/main.js', () => {
  let source = '';

  beforeAll(async () => {
    source = await buildBundle();
  }, 30_000);

  it('is one script that takes React from pluginLib and requires nothing', () => {
    expect(source).toMatch(/^var headlampCrossplaneTrace = /);
    expect(source).toContain('pluginLib.React');
    expect(source).not.toMatch(/require\(["']/);
    expect(source).not.toContain('jsx-runtime');
  });

  it('registers the sidebar entry, the routes and the map source when Headlamp calls initialize on the default export', () => {
    const headlamp = fakeHeadlamp();
    insideHeadlamp(headlamp, () => {
      loadAsModule(source, headlamp.lib).exports.default?.initialize();    });
    expectRegisteredOnce(headlamp);
  });

  it('registers them once when Headlamp instantiates the default export first', () => {
    const headlamp = fakeHeadlamp();
    insideHeadlamp(headlamp, () => {
      const Plugin = loadAsModule(source, headlamp.lib).exports.default;
      if (!Plugin) {
        throw new Error('The bundle exports no default plugin.');
      }
      new Plugin().initialize();
    });
    expectRegisteredOnce(headlamp);
  });

  it('runs as a plain script with pluginLib as a global', () => {
    const headlamp = fakeHeadlamp();
    const context: { pluginLib: unknown; headlampCrossplaneTrace?: unknown } = { pluginLib: headlamp.lib };
    runInNewContext(source, context);
    expect(typeof context.headlampCrossplaneTrace).toBe('function');
    (context.headlampCrossplaneTrace as () => void)();
    expectRegisteredOnce(headlamp);
  });
});
