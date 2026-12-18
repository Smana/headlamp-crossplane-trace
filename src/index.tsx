import { Headlamp, type Plugin } from '@kinvolk/headlamp-plugin/lib';
import { registerCrossplaneMapSource } from './integrations/map';
import { PLUGIN_ID, registerCrossplaneSettings } from './integrations/settings';
import { CompositeResourceList } from './xr/list';
import { headlampPluginLib, registerPlugin, useTraceRouteMatch, type HeadlampPluginLib } from './xr/headlamp';
import { TracePage } from './xr/trace';

/**
 * Headlamp plugin entrypoint. Headlamp runs the bundle once as a plain script,
 * which hands the plugin to `Headlamp.registerPlugin`; Headlamp then calls the
 * plugin's `initialize()` once, after it has loaded every plugin. Nothing else
 * registers anything, so nothing guards against registering twice.
 *
 * `initialize()` registers the `Crossplane` sidebar entry, the composite
 * resource list at `/crossplane`, the trace page at
 * `/crossplane/trace/:group/:version/:kind/:namespace/:name`, the map source
 * (`src/integrations/map.ts`) that draws every composite resource and its
 * composed resources on Headlamp's map, and the plugin's settings page
 * (`src/integrations/settings.ts`) on Headlamp's plugin settings.
 */

/** The id Headlamp files the plugin under. */
export { PLUGIN_ID };

export class CrossplaneTracePlugin implements Plugin {
  /**
   * Registers with the Headlamp library, `globalThis.pluginLib`. Headlamp
   * calls it with a `Registry` whose `registerSidebarItem` and `registerRoute`
   * it deprecates in favour of the library's own `registerSidebarEntry`,
   * `registerRoute` and `registerMapSource`, which `registerPlugin` and the map
   * source call through the library. Outside Headlamp (Storybook, tests) there
   * is no library, and nothing is registered.
   */
  initialize(): void {
    const lib = headlampPluginLib();
    if (!lib) {
      return;
    }
    registerPlugin(lib, {
      list: () => <CompositeResourceList lib={lib} />,
      trace: () => <TraceRoute lib={lib} />,
    });
    // A Headlamp without `registerMapSource` gets no map source, and keeps the pages.
    registerCrossplaneMapSource(lib);
    // A Headlamp without `registerPluginSettings` gets no settings page, and the pages keep the default settings.
    registerCrossplaneSettings(lib);
  }
}

/** The trace route's component: reads the route's parameters from Headlamp's router and shows the page. */
function TraceRoute({ lib }: { lib: HeadlampPluginLib }) {
  const match = useTraceRouteMatch();
  return <TracePage lib={lib} match={match} />;
}

Headlamp.registerPlugin(PLUGIN_ID, new CrossplaneTracePlugin());
