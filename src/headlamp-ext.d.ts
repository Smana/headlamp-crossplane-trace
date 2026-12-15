import type { GraphSource, Relation } from '@kinvolk/headlamp-plugin/lib/plugin/registry';

/**
 * Types of the Headlamp plugin API that `@kinvolk/headlamp-plugin` 0.14 does
 * not declare yet, for Headlamp 0.30 to 0.45, and helper types the plugin
 * fakes are checked against.
 *
 * Every shape here is taken from, or built out of, what the SDK already
 * exports; nothing is copied from Headlamp's source. When a later SDK
 * declares the same member, the augmentation merges with it and this file
 * shrinks to the helper types.
 *
 * `tsconfig.json` includes `src/`, so TypeScript reads this file on every
 * `npm run tsc` without an import.
 */

/**
 * A map source that loads its own nodes and edges: the `useData` branch of
 * the SDK's `GraphSource`, which also allows a source that only holds child
 * `sources`. A fake that takes a `MapSource` accepts one shape alone, so a
 * source that drifted to the v0.1 `{ name, load }` fails `npm run tsc`.
 */
export type MapSource = Extract<GraphSource, { useData: unknown }>;

declare module '@kinvolk/headlamp-plugin/lib/plugin/registry' {
  /**
   * `registerResourceRelationProvider(relation)`: Headlamp 0.45 registers a
   * relation between the nodes of two map sources, which the map draws as an
   * edge for each pair `predicate` accepts. The SDK's `Relation` is the
   * argument; `fromSource` is the `id` of the source the edges leave, and
   * `toSource` the `id` of the one they reach, or the same source when left
   * out.
   *
   * Not in `@kinvolk/headlamp-plugin` 0.14: check `hasRegisterResourceRelationProvider`
   * before calling it.
   */
  function registerResourceRelationProvider(relation: Relation): void;
}
