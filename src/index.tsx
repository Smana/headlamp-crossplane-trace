import { CompositeResourceList } from './xr/list';
import { headlampPluginLib, registerPlugin } from './xr/headlamp';

/**
 * Headlamp plugin entrypoint. Headlamp loads the plugin bundle, exposes its
 * own library as `globalThis.pluginLib`, and calls `initialize()` once.
 *
 * It registers the `Crossplane` sidebar entry, the composite resource list at
 * `/crossplane`, and the trace route `/crossplane/trace/:group/:version/:kind/:namespace/:name`,
 * which shows a placeholder until the trace page (Slice 4b) replaces
 * `TracePlaceholder`.
 */
export default function initialize(): void {
  const lib = headlampPluginLib();
  if (!lib) {
    // Not inside Headlamp (Storybook, tests): there is nothing to register with.
    return;
  }
  registerPlugin(lib, { list: () => <CompositeResourceList lib={lib} />, trace: TracePlaceholder });
}

/** Stands in for the trace page of Slice 4b. React Router v5 passes it the route's `match`. */
export function TracePlaceholder({ match }: { match?: { params: Record<string, string> } }) {
  const target = match?.params;
  return (
    <p role="status">
      {target
        ? `Trace of ${target.kind} ${target.name} in namespace ${target.namespace} (${target.group}/${target.version}): the trace view arrives in a later slice.`
        : 'Crossplane Trace: the trace view arrives in a later slice.'}
    </p>
  );
}
