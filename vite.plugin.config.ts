import { defineConfig, type Plugin } from 'vite';
import packageJson from './package.json';

/**
 * Builds the plugin Headlamp loads: `npm run build` writes `dist/main.js`, the
 * bundle, and `dist/package.json`, the manifest Headlamp checks before it runs
 * the bundle.
 *
 * This is not `vite.config.ts` on purpose. Vitest and Storybook pick that file
 * up, and neither needs a library build. `package.json` names this file in the
 * `build` script.
 */

/** The name of the global the bundle assigns its entry to. */
const GLOBAL_NAME = 'headlampCrossplaneTrace';

/**
 * What the bundle does not include: Headlamp hands a plugin its own copies as
 * the `pluginLib` object, and the bundle reads them from there.
 */
const PLUGIN_LIB_GLOBALS = {
  'react': 'pluginLib.React',
  'react-dom': 'pluginLib.ReactDom',
};

/**
 * The version range of `@kinvolk/headlamp-plugin` that Headlamp reads from a
 * plugin's `package.json` to decide whether the plugin is compatible. Headlamp
 * only reads it: it installs nothing, and the plugin takes its library from
 * `pluginLib`. The range is therefore declared here and not in the root
 * `package.json`, which stays installable without that package.
 */
const HEADLAMP_PLUGIN_COMPATIBILITY = '^0.14.0';

/**
 * Writes `package.json` next to `main.js`, so that the two files of `dist/`
 * are the whole plugin directory Headlamp loads: its name, version,
 * description and license come from the root `package.json`.
 */
function distManifest(): Plugin {
  return {
    name: 'headlamp-crossplane-trace:dist-manifest',
    generateBundle() {
      this.emitFile({
        type: 'asset',
        fileName: 'package.json',
        source: `${JSON.stringify(
          {
            name: packageJson.name,
            version: packageJson.version,
            description: packageJson.description,
            license: packageJson.license,
            main: 'main.js',
            devDependencies: { '@kinvolk/headlamp-plugin': HEADLAMP_PLUGIN_COMPATIBILITY },
          },
          null,
          2
        )}\n`,
      });
    },
  };
}

export default defineConfig({
  plugins: [distManifest()],
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    minify: false,
    lib: {
      entry: 'src/index.tsx',
      name: GLOBAL_NAME,
      formats: ['iife'],
      fileName: () => 'main.js',
    },
    rollupOptions: {
      external: Object.keys(PLUGIN_LIB_GLOBALS),
      output: {
        globals: PLUGIN_LIB_GLOBALS,
        // Headlamp's loaders run `main.js` two ways, and the plugin must
        // register with each without running anything twice: constructing the
        // plugin does nothing, `initialize` registers, once per plugin library.
        //  - As a CommonJS-style module: it gets the plugin on `module.exports`
        //    and calls `initialize` on the default export or on an instance.
        //  - As a plain browser script (`module` undefined), as Headlamp does
        //    from v0.45: nothing calls into the bundle afterwards, so the
        //    bundle registers itself while it is evaluated, with Headlamp's
        //    library from the `pluginLib` global.
        footer: `
;(function (entry) {
  var initialize = typeof entry === 'function' ? entry : entry.default;
  function CrossplaneTracePlugin() {}
  CrossplaneTracePlugin.initialize = initialize;
  CrossplaneTracePlugin.prototype.initialize = initialize;
  var commonJS = typeof module === 'object' && module !== null && !!module.exports;
  if (commonJS) {
    module.exports.default = CrossplaneTracePlugin;
    module.exports.initialize = initialize;
  }
  if (!commonJS && typeof pluginLib !== 'undefined' && typeof pluginLib.registerSidebarEntry === 'function') {
    initialize();
  }
})(${GLOBAL_NAME});`,
      },
    },
  },
  oxc: {
    // Classic JSX needs only `pluginLib.React`. The automatic runtime would
    // import `react/jsx-runtime`, which Headlamp does not hand to a plugin.
    jsx: { runtime: 'classic', development: false },
    jsxInject: `import React from 'react';`,
  },
});
