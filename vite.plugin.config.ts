import { defineConfig } from 'vite';

/**
 * Builds the plugin bundle Headlamp loads: `npm run build` writes
 * `dist/main.js`.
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

export default defineConfig({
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
        // Headlamp's loader runs `main.js` as a CommonJS-style module and calls
        // `initialize` on what it exported, on the default export directly or
        // on an instance of it. Hand it all three without running anything
        // twice: constructing the plugin does nothing, `initialize` registers.
        footer: `
;(function (entry) {
  var initialize = typeof entry === 'function' ? entry : entry.default;
  function CrossplaneTracePlugin() {}
  CrossplaneTracePlugin.initialize = initialize;
  CrossplaneTracePlugin.prototype.initialize = initialize;
  if (typeof module === 'object' && module !== null && module.exports) {
    module.exports.default = CrossplaneTracePlugin;
    module.exports.initialize = initialize;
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
