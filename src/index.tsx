/**
 * Headlamp plugin entrypoint. Headlamp loads the plugin bundle and calls
 * `initialize()` once, before it renders the UI.
 *
 * Nothing is registered yet. The trace builder (src/trace/), the composite
 * resource UI (src/xr/) and the map source (src/map/) arrive in later slices; at
 * that point this function takes Headlamp's plugin registration argument.
 */
export default function initialize(): void {
  // Intentionally empty in this slice.
}
