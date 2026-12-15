import { registerCrossplaneMapSource } from './map/source';
import { CompositeResourceList } from './xr/list';
import { headlampPluginLib, registerPlugin } from './xr/headlamp';
import { TracePage } from './xr/trace';

/**
 * Headlamp plugin entrypoint. Headlamp loads the plugin bundle and exposes its
 * own library as `globalThis.pluginLib`. The bundle calls `initialize()` while
 * it is evaluated: `@kinvolk/headlamp-plugin` builds `main.js` as a UMD module
 * that Headlamp runs once as a plain script, and nothing in Headlamp calls the
 * bundle's default export afterwards.
 *
 * It registers the `Crossplane` sidebar entry, the composite resource list at
 * `/crossplane`, the trace page at
 * `/crossplane/trace/:group/:version/:kind/:namespace/:name`, and the map
 * source that draws every composite resource on Headlamp's map.
 */

/** The Headlamp libraries this plugin has already registered with. */
const registered = new WeakSet<object>();

export default function initialize(): void {
  const lib = headlampPluginLib();
  if (!lib) {
    // Not inside Headlamp (Storybook, tests): there is nothing to register with.
    return;
  }
  if (registered.has(lib)) {
    // Already registered with this library: a second sidebar entry and a
    // second copy of each route would only duplicate what Headlamp shows.
    return;
  }
  registerPlugin(lib, {
    list: () => <CompositeResourceList lib={lib} />,
    // React Router v5 passes the route's `match` to the component.
    trace: (props) => <TracePage lib={lib} match={props.match} />,
  });
  // A Headlamp without `registerMapSource` gets no map source, and keeps the pages.
  registerCrossplaneMapSource(lib);
  registered.add(lib);
}

initialize();
