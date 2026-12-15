import type { ReactElement } from 'react';
import { render } from '@testing-library/react';
import type { Relation } from '@kinvolk/headlamp-plugin/lib/components/resourceMap/graph/graphModel';
import type { GraphSource } from '@kinvolk/headlamp-plugin/lib/plugin/registry';
import type { MapSource } from '../headlamp-ext.d';

/**
 * Typed fakes of Headlamp's plugin API, for tests and stories.
 *
 * Every fake is checked with `satisfies` against the type of the SDK's own
 * function (`@kinvolk/headlamp-plugin/lib/plugin/registry`), or against
 * `src/headlamp-ext.d.ts` where the SDK declares nothing yet, so a fake
 * drifts no further from Headlamp than the SDK itself. No shape is copied by
 * hand and nothing is cast with `as`: when the SDK changes a signature,
 * `npm run tsc` fails here, in one file, instead of in a test that still
 * passes against an outdated copy.
 *
 * `fakePluginLib` is stricter than Headlamp on one point on purpose: its
 * `registerMapSource` takes a `MapSource`, which must carry `useData`, while
 * Headlamp's `GraphSource` also allows a source made of child `sources`. A
 * map source with the v0.1 shape `{ name, load }` therefore fails to
 * compile against the fake, where Headlamp would have accepted the object
 * and silently drawn nothing.
 */

/** The SDK's registry module: the functions the fakes below are typed against. */
type RegistryModule = typeof import('@kinvolk/headlamp-plugin/lib/plugin/registry');

/** The `register*` functions of the SDK the fake library offers, by their own signatures. */
export type FakeRegistry = Pick<
  RegistryModule,
  | 'registerSidebarEntry'
  | 'registerRoute'
  | 'registerMapSource'
  | 'registerKindIcon'
  | 'registerKubeObjectGlance'
  | 'registerDetailsViewSection'
  | 'registerResourceTableColumnsProcessor'
  | 'registerPluginSettings'
> & {
  /** Declared by `src/headlamp-ext.d.ts`, not by the SDK yet. */
  registerResourceRelationProvider: RegistryModule['registerResourceRelationProvider'];
};

/** The arguments of one `register*` function of `FakeRegistry`. */
type Registered<Name extends keyof FakeRegistry> = Parameters<FakeRegistry[Name]>[0];

/**
 * What the fake library was asked to register, in the order it was asked.
 * The map sources are Headlamp's `GraphSource`, the type Headlamp receives,
 * although the fake's `registerMapSource` accepts a `MapSource` alone.
 */
export interface FakeRegistrations {
  sidebarEntries: Registered<'registerSidebarEntry'>[];
  routes: Registered<'registerRoute'>[];
  mapSources: GraphSource[];
  kindIcons: Parameters<FakeRegistry['registerKindIcon']>[];
  glances: Registered<'registerKubeObjectGlance'>[];
  detailsViewSections: Registered<'registerDetailsViewSection'>[];
  resourceTableColumnsProcessors: Registered<'registerResourceTableColumnsProcessor'>[];
  resourceRelationProviders: Relation[];
  pluginSettings: Parameters<FakeRegistry['registerPluginSettings']>[];
}

/** An `ApiProxy` that answers every request with the same body and records each path. */
export interface FakeApiProxy {
  request(path: string): Promise<unknown>;
  /** Every path requested, in order. */
  readonly paths: string[];
}

/** The library the fakes build: the SDK's `register*` functions, `ApiProxy`, and what they recorded. */
export interface FakePluginLibrary extends FakeRegistrations {
  registerSidebarEntry: FakeRegistry['registerSidebarEntry'];
  registerRoute: FakeRegistry['registerRoute'];
  /** Takes a `MapSource`, so a source without `useData` does not compile. */
  registerMapSource: (source: MapSource) => void;
  registerKindIcon: FakeRegistry['registerKindIcon'];
  registerKubeObjectGlance: FakeRegistry['registerKubeObjectGlance'];
  registerDetailsViewSection: FakeRegistry['registerDetailsViewSection'];
  registerResourceTableColumnsProcessor: FakeRegistry['registerResourceTableColumnsProcessor'];
  registerResourceRelationProvider: FakeRegistry['registerResourceRelationProvider'];
  registerPluginSettings: FakeRegistry['registerPluginSettings'];
  ApiProxy: FakeApiProxy;
}

/** What `fakeApiProxy` answers: a fixed body, or a function of the path. */
export type FakeApiResponse = unknown | ((path: string) => unknown);

/**
 * An `ApiProxy` whose `request` resolves to `response`: the same body for every
 * path, or what the function answers for that path. Every requested path is
 * kept in `paths`.
 */
export function fakeApiProxy(response: FakeApiResponse = { items: [] }): FakeApiProxy {
  const paths: string[] = [];
  const proxy = {
    async request(path: string) {
      paths.push(path);
      return typeof response === 'function' ? response(path) : response;
    },
    paths,
  } satisfies FakeApiProxy;
  return proxy;
}

/**
 * A Headlamp plugin library that records what is registered, through the
 * SDK's own `register*` signatures, and answers no cluster request. It has
 * every function of `FakeRegistry`, including `registerResourceRelationProvider`,
 * which only Headlamp 0.45 and later offer; `withoutRegisterFunctions` removes
 * the ones an older Headlamp lacks.
 */
export function fakePluginLibrary(): FakePluginLibrary {
  const registrations: FakeRegistrations = {
    sidebarEntries: [],
    routes: [],
    mapSources: [],
    kindIcons: [],
    glances: [],
    detailsViewSections: [],
    resourceTableColumnsProcessors: [],
    resourceRelationProviders: [],
    pluginSettings: [],
  };
  // The SDK's signatures, checked once, here: `satisfies` fails `npm run tsc` when a fake drifts
  // from `@kinvolk/headlamp-plugin`, or from the augmentation in `src/headlamp-ext.d.ts`.
  const register = {
    registerSidebarEntry: (entry) => {
      registrations.sidebarEntries.push(entry);
    },
    registerRoute: (route) => {
      registrations.routes.push(route);
    },
    registerKindIcon: (kind, definition, apiGroup) => {
      registrations.kindIcons.push([kind, definition, apiGroup]);
    },
    registerKubeObjectGlance: (glance) => {
      registrations.glances.push(glance);
    },
    registerDetailsViewSection: (section) => {
      registrations.detailsViewSections.push(section);
    },
    registerResourceTableColumnsProcessor: (processor) => {
      registrations.resourceTableColumnsProcessors.push(processor);
    },
    registerResourceRelationProvider: (relation) => {
      registrations.resourceRelationProviders.push(relation);
    },
    registerPluginSettings: (name, component) => {
      registrations.pluginSettings.push([name, component]);
    },
  } satisfies Omit<FakeRegistry, 'registerMapSource'>;
  // The one member narrower than the SDK's: it takes a `MapSource`, which must carry `useData`,
  // where the SDK's `registerMapSource` also takes a source made of child `sources`. Checked against
  // the fake library's own type, which `satisfies` holds to the `MapSource` of `src/headlamp-ext.d.ts`.
  const registerMapSource = ((source: MapSource) => {
    registrations.mapSources.push(source);
  }) satisfies FakePluginLibrary['registerMapSource'];
  const ApiProxy = fakeApiProxy();

  return { ...registrations, ...register, registerMapSource, ApiProxy };
}

/** Every `register*` function the fake library offers. */
export const FAKE_REGISTER_FUNCTION_NAMES = [
  'registerSidebarEntry',
  'registerRoute',
  'registerMapSource',
  'registerKindIcon',
  'registerKubeObjectGlance',
  'registerDetailsViewSection',
  'registerResourceTableColumnsProcessor',
  'registerResourceRelationProvider',
  'registerPluginSettings',
] as const satisfies readonly (keyof FakeRegistry)[];

/** One of `FAKE_REGISTER_FUNCTION_NAMES`. */
export type FakeRegisterFunctionName = (typeof FAKE_REGISTER_FUNCTION_NAMES)[number];

/** A fake library on a Headlamp that lacks some of the `register*` functions: those members are `undefined`. */
export type PartialPluginLibrary = Omit<FakePluginLibrary, FakeRegisterFunctionName> & Partial<Pick<FakePluginLibrary, FakeRegisterFunctionName>>;

/**
 * `library` without the `register*` functions in `without`, as a Headlamp
 * older than the one that added them hands its library to the plugin: each
 * member is `undefined`, as it is on the page, so code that reads it gets the
 * same `undefined` it would there. Everything else, including what was
 * already registered, is kept.
 */
export function withoutRegisterFunctions(library: FakePluginLibrary, ...without: FakeRegisterFunctionName[]): PartialPluginLibrary {
  const removed: Partial<Record<FakeRegisterFunctionName, undefined>> = {};
  for (const name of without) {
    removed[name] = undefined;
  }
  return { ...library, ...removed };
}

/** The colour schemes a view is rendered under. */
export type ColorScheme = 'light' | 'dark';

/**
 * Renders `ui` with Testing Library, wrapped in an element that carries the
 * colour scheme `scheme` as Headlamp's page does: `data-theme` and the CSS
 * `color-scheme`, which a browser reads for its default colours. A test reads
 * the result with Testing Library's queries. Returns what `@testing-library/react`'s
 * `render` does, so the test can ask for the container or clean up.
 *
 * jsdom has no `matchMedia`, so a component that reads `prefers-color-scheme`
 * sees no scheme here; the wrapper is what the scheme is carried by.
 */
export function renderWithTheme(ui: ReactElement, scheme: ColorScheme = 'light') {
  return render(ui, {
    wrapper: ({ children }) => (
      <div data-testid="theme-wrapper" data-theme={scheme} style={{ colorScheme: scheme }}>
        {children}
      </div>
    ),
  });
}
