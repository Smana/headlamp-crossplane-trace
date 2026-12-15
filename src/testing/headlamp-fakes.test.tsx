import { describe, expect, it, vi } from 'vitest';
import { detectCapabilities } from '../headlamp/capabilities';
import {
  FAKE_REGISTER_FUNCTION_NAMES,
  fakeApiProxy,
  fakePluginLibrary,
  renderWithTheme,
  withoutRegisterFunctions,
} from './headlamp-fakes';

describe('fakePluginLibrary', () => {
  it('offers every register function the fake is typed against, and records what each is given', () => {
    const lib = fakePluginLibrary();
    expect(detectCapabilities(lib)).toEqual({
      registerMapSource: true,
      registerKindIcon: true,
      registerKubeObjectGlance: true,
      registerDetailsViewSection: true,
      registerResourceTableColumnsProcessor: true,
      registerResourceRelationProvider: true,
      registerPluginSettings: true,
    });

    lib.registerMapSource({ id: 'crossplane', label: 'Crossplane', useData: () => ({ nodes: [], edges: [] }) });
    lib.registerKindIcon('App', { icon: 'an icon', color: '#ff0000' }, 'platform.example.io');
    lib.registerKubeObjectGlance({ id: 'status', component: () => null });
    lib.registerDetailsViewSection(({ resource }) => `details of ${resource.kind}`);
    lib.registerResourceTableColumnsProcessor({ id: 'age', processor: ({ columns }) => columns });
    lib.registerResourceTableColumnsProcessor(({ id, columns }) => columns.filter((column) => column !== id));
    lib.registerResourceRelationProvider({ fromSource: 'crossplane', predicate: () => false });
    lib.registerPluginSettings('crossplane-trace', null);
    lib.registerSidebarEntry({ parent: null, name: 'crossplane', label: 'Crossplane', url: '/crossplane' });
    lib.registerRoute({ path: '/crossplane', sidebar: 'crossplane', component: () => null });

    expect(lib.mapSources.map((source) => source.id)).toEqual(['crossplane']);
    expect(lib.kindIcons).toEqual([['App', { icon: 'an icon', color: '#ff0000' }, 'platform.example.io']]);
    expect(lib.glances.map((glance) => glance.id)).toEqual(['status']);
    expect(lib.detailsViewSections).toHaveLength(1);
    expect(lib.resourceTableColumnsProcessors.map((processor) => ('id' in processor ? processor.id : 'a function'))).toEqual(['age', 'a function']);
    expect(lib.resourceRelationProviders.map((relation) => relation.fromSource)).toEqual(['crossplane']);
    expect(lib.pluginSettings).toEqual([['crossplane-trace', null]]);
    expect(lib.sidebarEntries.map((entry) => entry.label)).toEqual(['Crossplane']);
    expect(lib.routes.map((route) => route.path)).toEqual(['/crossplane']);
  });

  it('records the same source Headlamp receives, as a GraphSource', () => {
    const lib = fakePluginLibrary();
    const source = { id: 'crossplane', label: 'Crossplane', useData: () => null };
    lib.registerMapSource(source);
    expect(lib.mapSources).toEqual([source]);
  });

  // The v0.1 map source: `{ name, load }`. Headlamp's `registerMapSource` took the object and
  // drew nothing; the fake's parameter is a `MapSource`, which must carry `useData`, so the
  // shape fails to compile here. Removing the directive fails `npm run tsc`.
  it('does not accept the v0.1 map source shape', () => {
    const lib = fakePluginLibrary();
    // @ts-expect-error: `{ name, load }` is not a MapSource: `id`, `label` and `useData` are missing.
    lib.registerMapSource({ name: 'Crossplane', load: async () => ({ graph: { nodes: [], edges: [] }, notices: [] }) });
    expect(lib.mapSources).toEqual([expect.objectContaining({ name: 'Crossplane' })]);
  });

  it('does not accept a map source without useData either', () => {
    const lib = fakePluginLibrary();
    // @ts-expect-error: a MapSource loads its data with `useData`.
    lib.registerMapSource({ id: 'crossplane', label: 'Crossplane' });
    expect(lib.mapSources).toHaveLength(1);
  });
});

describe('fakeApiProxy', () => {
  it('answers every request with the same body and records the paths', async () => {
    const proxy = fakeApiProxy({ items: [] });
    expect(await proxy.request('/apis/platform.example.io/v1alpha1/apps')).toEqual({ items: [] });
    expect(await proxy.request('/apis/apps/v1/deployments')).toEqual({ items: [] });
    expect(proxy.paths).toEqual(['/apis/platform.example.io/v1alpha1/apps', '/apis/apps/v1/deployments']);
  });

  it('answers a path with what the function gives for it', async () => {
    const proxy = fakeApiProxy((path: string) => ({ path }));
    expect(await proxy.request('/api/v1')).toEqual({ path: '/api/v1' });
  });
});

describe('withoutRegisterFunctions', () => {
  it('gives undefined for the functions a Headlamp lacks, and keeps the rest', () => {
    const lib = fakePluginLibrary();
    lib.registerRoute({ path: '/crossplane', sidebar: 'crossplane', component: () => null });
    const older = withoutRegisterFunctions(lib, 'registerMapSource', 'registerResourceRelationProvider');

    expect(older.registerMapSource).toBeUndefined();
    expect(older.registerResourceRelationProvider).toBeUndefined();
    expect(typeof older.registerSidebarEntry).toBe('function');
    expect(typeof older.registerRoute).toBe('function');
    expect(older.routes.map((route) => route.path)).toEqual(['/crossplane']);
    // `detectCapabilities` answers for the seven names it gates on, and reads the same `undefined`.
    expect(detectCapabilities(older)).toMatchObject({
      registerMapSource: false,
      registerResourceRelationProvider: false,
      registerKindIcon: true,
    });
  });

  it('names every register function the fake library offers', () => {
    const lib = fakePluginLibrary();
    for (const name of FAKE_REGISTER_FUNCTION_NAMES) {
      expect(typeof lib[name]).toBe('function');
    }
    expect(FAKE_REGISTER_FUNCTION_NAMES).toHaveLength(9);
  });
});

describe('renderWithTheme', () => {
  it('renders the view under a wrapper that carries the colour scheme', () => {
    const light = renderWithTheme(<p>A view</p>, 'light');
    expect(light.getByText('A view')).toBeTruthy();
    const wrapper = light.getByTestId('theme-wrapper');
    expect(wrapper.getAttribute('data-theme')).toBe('light');
    expect(wrapper.style.colorScheme).toBe('light');
    light.unmount();

    const dark = renderWithTheme(<p>Another view</p>, 'dark');
    expect(dark.getByTestId('theme-wrapper').getAttribute('data-theme')).toBe('dark');
    expect(dark.getByTestId('theme-wrapper').style.colorScheme).toBe('dark');
  });

  it('defaults to the light scheme, and cleans up between renders', () => {
    const rendered = renderWithTheme(<p>Default</p>);
    expect(rendered.getByTestId('theme-wrapper').getAttribute('data-theme')).toBe('light');
    rendered.unmount();
    expect(document.body.textContent).toBe('');
  });

  it('renders nothing of the view once unmounted', () => {
    const spy = vi.fn();
    const rendered = renderWithTheme(<p onClick={spy}>Click</p>);
    rendered.getByText('Click').click();
    expect(spy).toHaveBeenCalledTimes(1);
  });
});
