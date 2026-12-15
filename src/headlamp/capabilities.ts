/**
 * Runtime capability detection for Headlamp's plugin API.
 *
 * A plugin bundle runs on whatever Headlamp loads it, and a Headlamp older
 * than the one a `register*` call was written against does not have that
 * function: calling it throws, and the plugin's pages go with it. Each
 * `hasRegister*` function answers whether the library offers one API, so the
 * plugin skips what the running Headlamp cannot do and keeps the rest.
 *
 * Pure TypeScript: nothing here imports React or Headlamp, so the checks run
 * anywhere and never evaluate the SDK module, which needs a browser.
 */

/** A plugin library or `Registry` of unknown shape, read one member at a time. */
export type HeadlampRegistry = object | null | undefined;

/** The names of the `register*` functions of Headlamp's plugin API this plugin gates on. */
export const REGISTER_FUNCTION_NAMES = [
  'registerMapSource',
  'registerKindIcon',
  'registerKubeObjectGlance',
  'registerDetailsViewSection',
  'registerResourceTableColumnsProcessor',
  'registerResourceRelationProvider',
  'registerPluginSettings',
] as const;

/** One of `REGISTER_FUNCTION_NAMES`. */
export type RegisterFunctionName = (typeof REGISTER_FUNCTION_NAMES)[number];

/** What a Headlamp offers of the `register*` functions above, by name. */
export type Capabilities = Record<RegisterFunctionName, boolean>;

/**
 * Whether `registry` offers a function under `name`. Anything that is not an
 * object, or whose member is not a function, has no such capability.
 */
export function hasRegisterFunction(registry: HeadlampRegistry, name: RegisterFunctionName): boolean {
  if (typeof registry !== 'object' || registry === null) {
    return false;
  }
  return typeof (registry as Record<string, unknown>)[name] === 'function';
}

/** Whether Headlamp offers `registerMapSource`, which draws a plugin's graph on the map. */
export function hasRegisterMapSource(registry: HeadlampRegistry): boolean {
  return hasRegisterFunction(registry, 'registerMapSource');
}

/** Whether Headlamp offers `registerKindIcon`, which gives a kind its icon on the map. */
export function hasRegisterKindIcon(registry: HeadlampRegistry): boolean {
  return hasRegisterFunction(registry, 'registerKindIcon');
}

/** Whether Headlamp offers `registerKubeObjectGlance`, which renders a node of the map. */
export function hasRegisterKubeObjectGlance(registry: HeadlampRegistry): boolean {
  return hasRegisterFunction(registry, 'registerKubeObjectGlance');
}

/** Whether Headlamp offers `registerDetailsViewSection`, which adds a section to a resource's details page. */
export function hasRegisterDetailsViewSection(registry: HeadlampRegistry): boolean {
  return hasRegisterFunction(registry, 'registerDetailsViewSection');
}

/** Whether Headlamp offers `registerResourceTableColumnsProcessor`, which edits the columns of resource lists. */
export function hasRegisterResourceTableColumnsProcessor(registry: HeadlampRegistry): boolean {
  return hasRegisterFunction(registry, 'registerResourceTableColumnsProcessor');
}

/** Whether Headlamp offers `registerResourceRelationProvider`, added in Headlamp 0.45 and not declared by the SDK yet. */
export function hasRegisterResourceRelationProvider(registry: HeadlampRegistry): boolean {
  return hasRegisterFunction(registry, 'registerResourceRelationProvider');
}

/** Whether Headlamp offers `registerPluginSettings`, which adds the plugin's page to Headlamp's settings. */
export function hasRegisterPluginSettings(registry: HeadlampRegistry): boolean {
  return hasRegisterFunction(registry, 'registerPluginSettings');
}

/**
 * What `registry` offers of every `register*` function of `REGISTER_FUNCTION_NAMES`,
 * by name: `true` where the member is a function, `false` where it is missing
 * or is anything else. A registry that is not an object has none.
 */
export function detectCapabilities(registry: HeadlampRegistry): Capabilities {
  return {
    registerMapSource: hasRegisterMapSource(registry),
    registerKindIcon: hasRegisterKindIcon(registry),
    registerKubeObjectGlance: hasRegisterKubeObjectGlance(registry),
    registerDetailsViewSection: hasRegisterDetailsViewSection(registry),
    registerResourceTableColumnsProcessor: hasRegisterResourceTableColumnsProcessor(registry),
    registerResourceRelationProvider: hasRegisterResourceRelationProvider(registry),
    registerPluginSettings: hasRegisterPluginSettings(registry),
  };
}
