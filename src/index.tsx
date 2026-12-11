import { CompositeResourceList } from './xr/list';
import { headlampPluginLib, registerPlugin } from './xr/headlamp';
import { TracePage } from './xr/trace';

/**
 * Headlamp plugin entrypoint. Headlamp loads the plugin bundle, exposes its
 * own library as `globalThis.pluginLib`, and calls `initialize()` once.
 *
 * It registers the `Crossplane` sidebar entry, the composite resource list at
 * `/crossplane`, and the trace page at
 * `/crossplane/trace/:group/:version/:kind/:namespace/:name`.
 */
export default function initialize(): void {
  const lib = headlampPluginLib();
  if (!lib) {
    // Not inside Headlamp (Storybook, tests): there is nothing to register with.
    return;
  }
  registerPlugin(lib, {
    list: () => <CompositeResourceList lib={lib} />,
    // React Router v5 passes the route's `match` to the component.
    trace: (props) => <TracePage lib={lib} match={props.match} />,
  });
}
