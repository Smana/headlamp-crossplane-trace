import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { useLocation } from 'react-router-dom';
import { renderToStaticMarkup } from 'react-dom/server';
import { useState, useSyncExternalStore } from 'react';
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import { darkTheme, lightTheme } from '@kinvolk/headlamp-plugin/lib/components/App/defaultAppThemes';
import type { ConfigStore } from '@kinvolk/headlamp-plugin/lib/plugin/configStore';
import { createMuiTheme } from '@kinvolk/headlamp-plugin/lib/lib/themes';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createObjectCache } from '../data/cache';
import type { ListAdapter } from '../data/useCompositeResources';
import { DEFAULT_STUCK_THRESHOLD_MS } from '../trace/status';
import type { K8sObject } from '../trace/types';
import { fakePluginLibrary, renderWithTheme, withoutRegisterFunctions, type ColorScheme } from '../testing/headlamp-fakes';
import type { HeadlampPluginLib } from '../xr/headlamp';
import { CompositeResourceList } from '../xr/list';
import type { CrossplanePluginSettings } from './settings';
import {
  CrossplaneSettings,
  DEFAULT_PLUGIN_SETTINGS,
  MIN_STUCK_THRESHOLD_MINUTES,
  normalizePluginSettings,
  PLUGIN_ID,
  registerCrossplaneSettings,
  saveCrossplaneSettings,
  stuckThresholdMs,
  useCrossplaneSettings,
} from './settings';

/**
 * The plugin's settings, through Testing Library: the settings page and the
 * live list together, so that a change of the page is seen in the rows, as it
 * is in Headlamp. The settings live in memory here, where nothing evaluates
 * the SDK's `ConfigStore`; one test installs a fake of that store, typed
 * against the SDK's class, to read the path Headlamp takes.
 */

interface Fixture {
  description: string;
  objects: K8sObject[];
}

const FIXTURES_DIR = join(import.meta.dirname, '../../fixtures');

/** A cluster object set of `fixtures/`, loaded as `src/trace/build.test.ts` loads one. */
function loadFixture(file: string): Fixture {
  return JSON.parse(readFileSync(join(FIXTURES_DIR, file), 'utf8')) as Fixture;
}

/** The composite of a fixture, under another name when `name` is given. */
function compositeOf(fixture: Fixture, name?: string): K8sObject {
  const composite = fixture.objects.find((object) => object.kind === 'App');
  if (!composite) {
    throw new Error(`${fixture.description} has no composite resource.`);
  }
  return name === undefined ? composite : { ...composite, metadata: { ...composite.metadata, name, uid: `uid-${name}` } };
}

/** The composite of `failing-managed`: Ready `False` with reason `Creating` since five minutes before `NOW`. */
const CREATING = compositeOf(loadFixture('failing-managed.json'));
/** The composite of `healthy`: Ready `True`. */
const READY = compositeOf(loadFixture('healthy.json'), 'demo-app-healthy');

/** The clock: five minutes after the `Creating` composite's Ready condition last changed, so it is Progressing under the ten-minute default and Stuck under one minute. */
const NOW = Date.parse('2026-12-10T13:20:54Z');

/** The definition of the `App` kind, as the hook discovers it. */
const DEFINITION: K8sObject = {
  apiVersion: 'apiextensions.crossplane.io/v1',
  kind: 'CompositeResourceDefinition',
  metadata: { name: 'apps.platform.example.io', uid: 'uid-xrd-apps', resourceVersion: '1' },
  spec: {
    group: 'platform.example.io',
    scope: 'Namespaced',
    names: { kind: 'App', plural: 'apps' },
    versions: [{ name: 'v1alpha1', served: true, storage: true }],
  },
};

/** A cluster behind a `ListAdapter` that lists the definition and the composites given, at once. */
function clusterOf(composites: K8sObject[]): ListAdapter {
  const objects = [DEFINITION, ...composites];
  return (request, onUpdate) => {
    for (const namespace of request.namespaces ?? [undefined]) {
      onUpdate({
        type: 'listed',
        namespace,
        items: objects.filter((object) => object.apiVersion === request.kind.apiVersion && object.kind === request.kind.kind),
      });
    }
    return () => {};
  };
}

/** Headlamp's plugin library as the live list needs it outside a cluster: it registers nothing and answers no request. */
const LIB = {
  registerSidebarEntry() {},
  registerRoute() {},
  ApiProxy: { request: async () => ({ items: [] }) },
} satisfies HeadlampPluginLib;

/** Headlamp's own MUI theme for `scheme`, as its page applies it. */
function headlampTheme(scheme: ColorScheme) {
  return createMuiTheme(scheme === 'dark' ? darkTheme : lightTheme);
}

/** The URL of the rendered page, as its router holds it. */
interface Page {
  /** The query string of the list's URL, which holds its filter. */
  search(): string;
}

/** Renders the settings page above the live list of `composites`, on `path`, under Headlamp's `scheme` theme. */
function renderSettingsAndList(composites: K8sObject[], path = '/crossplane', scheme: ColorScheme = 'light'): Page {
  let location: ReturnType<typeof useLocation> | undefined;
  function LocationProbe() {
    location = useLocation();
    return null;
  }
  renderWithTheme(
    <MemoryRouter initialEntries={[path]}>
      <LocationProbe />
      <ThemeProvider theme={headlampTheme(scheme)}>
        <CrossplaneSettings />
        <CompositeResourceList lib={LIB} listAdapter={clusterOf(composites)} cache={createObjectCache()} now={() => NOW} />
      </ThemeProvider>
    </MemoryRouter>,
    scheme
  );
  return {
    search: () => location?.search ?? '',
  };
}

/** The rows of the list's table, by the name of the composite each links to. */
function rows(): Map<string, HTMLElement> {
  const table = screen.getByRole('table', { name: 'Composite resources' });
  const byName = new Map<string, HTMLElement>();
  for (const row of within(table).getAllByRole('row')) {
    const link = within(row).queryByRole('link');
    if (link) {
      byName.set(link.textContent ?? '', row);
    }
  }
  return byName;
}

/** The status the badge of `row` names: the Status column is the fourth cell. */
function statusOf(row: HTMLElement): string | null | undefined {
  return within(row).getAllByRole('cell')[3]?.querySelector('[data-status]')?.getAttribute('data-status');
}

/** The stuck threshold field of the settings page. */
function thresholdField(): HTMLInputElement {
  return screen.getByLabelText('Stuck threshold (minutes)');
}

/** The switch of the settings page: its input, which is a checkbox to the accessibility tree. */
function hideReadySwitch(): HTMLInputElement {
  return screen.getByLabelText('Hide Ready XRs by default');
}

/** The list's rows, once the cluster has answered. */
async function listedRows() {
  return waitFor(() => {
    const listed = rows();
    if (listed.size === 0) {
      throw new Error('The list shows no row yet.');
    }
    return listed;
  });
}

beforeEach(() => {
  // The settings are module-wide: every test starts from the defaults.
  saveCrossplaneSettings(DEFAULT_PLUGIN_SETTINGS);
});

afterEach(cleanup);

describe('the settings of the plugin', () => {
  it('defaults to ten minutes, the threshold of `src/trace/status.ts`, and to listing every composite', () => {
    expect(DEFAULT_PLUGIN_SETTINGS).toEqual({ stuckThresholdMinutes: 10, hideReadyByDefault: false });
    expect(stuckThresholdMs(DEFAULT_PLUGIN_SETTINGS)).toBe(DEFAULT_STUCK_THRESHOLD_MS);
    expect(MIN_STUCK_THRESHOLD_MINUTES).toBe(1);
    expect(PLUGIN_ID).toBe('headlamp-crossplane-trace');
  });

  it('reads settings of any shape as valid ones: a threshold that is not a number is the default, one below one minute is raised to it, and only `true` hides Ready composites', () => {
    expect(normalizePluginSettings(undefined)).toEqual(DEFAULT_PLUGIN_SETTINGS);
    expect(normalizePluginSettings('ten')).toEqual(DEFAULT_PLUGIN_SETTINGS);
    expect(normalizePluginSettings({})).toEqual(DEFAULT_PLUGIN_SETTINGS);
    expect(normalizePluginSettings({ stuckThresholdMinutes: Number.NaN, hideReadyByDefault: 'yes' })).toEqual(DEFAULT_PLUGIN_SETTINGS);
    expect(normalizePluginSettings({ stuckThresholdMinutes: 0, hideReadyByDefault: true })).toEqual({ stuckThresholdMinutes: 1, hideReadyByDefault: true });
    expect(normalizePluginSettings({ stuckThresholdMinutes: -5 })).toEqual({ ...DEFAULT_PLUGIN_SETTINGS, stuckThresholdMinutes: 1 });
    expect(normalizePluginSettings({ stuckThresholdMinutes: 2.5 })).toEqual({ stuckThresholdMinutes: 2.5, hideReadyByDefault: false });
    expect(stuckThresholdMs({ stuckThresholdMinutes: 0, hideReadyByDefault: false })).toBe(60_000);
    expect(stuckThresholdMs({ stuckThresholdMinutes: 1.5, hideReadyByDefault: false })).toBe(90_000);
  });
});

describe('CrossplaneSettings', () => {
  it('shows the saved settings: a number field for the stuck threshold and a switch for hiding Ready composites', () => {
    renderWithTheme(<CrossplaneSettings />);
    expect(thresholdField().value).toBe('10');
    expect(thresholdField().getAttribute('min')).toBe('1');
    expect(hideReadySwitch().checked).toBe(false);
  });

  it('saves a threshold it is told, as a reader of the settings sees it', async () => {
    saveCrossplaneSettings({ stuckThresholdMinutes: 4, hideReadyByDefault: true });
    renderWithTheme(<CrossplaneSettings />);
    expect(thresholdField().value).toBe('4');
    expect(hideReadySwitch().checked).toBe(true);

    fireEvent.change(thresholdField(), { target: { value: '7' } });
    fireEvent.click(hideReadySwitch());
    await waitFor(() => expect(readSettings()).toEqual({ stuckThresholdMinutes: 7, hideReadyByDefault: false }));
  });

  it('keeps what is typed in the threshold field, saves a valid value, and replaces an empty or too small one once the field is left', async () => {
    renderWithTheme(<CrossplaneSettings />);
    fireEvent.change(thresholdField(), { target: { value: '0' } });
    // The field keeps the `0` the user typed, says why it is not saved as such, and saves the smallest threshold instead.
    expect(thresholdField().value).toBe('0');
    expect(screen.getByText(/At least 1 minute/)).not.toBeNull();
    await waitFor(() => expect(readSettings().stuckThresholdMinutes).toBe(1));

    fireEvent.change(thresholdField(), { target: { value: '' } });
    expect(thresholdField().value).toBe('');
    expect(readSettings().stuckThresholdMinutes).toBe(1);

    fireEvent.blur(thresholdField());
    expect(thresholdField().value).toBe('1');
  });
});

/** The settings as `useCrossplaneSettings` reads them, outside React. */
function readSettings() {
  let read: ReturnType<typeof useCrossplaneSettings> | undefined;
  function Probe() {
    read = useCrossplaneSettings();
    return null;
  }
  const rendered = renderWithTheme(<Probe />);
  rendered.unmount();
  if (!read) {
    throw new Error('The probe read no settings.');
  }
  return read;
}

describe('the stuck threshold in the list', () => {
  it('moves a Creating composite from Progressing to Stuck when the threshold is lowered under it', async () => {
    renderSettingsAndList([CREATING, READY]);
    const before = await listedRows();
    expect(statusOf(before.get('demo-app')!)).toBe('Progressing');
    expect(screen.getByRole('button', { name: '1 Progressing' })).not.toBeNull();

    fireEvent.change(thresholdField(), { target: { value: '1' } });

    await waitFor(() => expect(statusOf(rows().get('demo-app')!)).toBe('Stuck'));
    expect(screen.queryByRole('button', { name: '1 Progressing' })).toBeNull();
    expect(screen.getByRole('button', { name: '1 Stuck' })).not.toBeNull();
    // A composite that is Ready is neither.
    expect(statusOf(rows().get('demo-app-healthy')!)).toBe('Ready');
  });

  it('moves it back when the threshold is raised again', async () => {
    saveCrossplaneSettings({ stuckThresholdMinutes: 1, hideReadyByDefault: false });
    renderSettingsAndList([CREATING]);
    expect(statusOf((await listedRows()).get('demo-app')!)).toBe('Stuck');

    fireEvent.change(thresholdField(), { target: { value: '10' } });

    await waitFor(() => expect(statusOf(rows().get('demo-app')!)).toBe('Progressing'));
  });
});

describe('hiding Ready composites by default', () => {
  it('hides the Ready rows of the list, with a notice, while the URL names no status', async () => {
    renderSettingsAndList([CREATING, READY]);
    expect([...(await listedRows()).keys()]).toEqual(['demo-app', 'demo-app-healthy']);
    expect(screen.queryByText(/hidden by the plugin setting/)).toBeNull();

    fireEvent.click(hideReadySwitch());

    await waitFor(() => expect([...rows().keys()]).toEqual(['demo-app']));
    expect(screen.getByRole('status').textContent).toContain('1 Ready composite resource is hidden by the plugin setting.');
    // The chips still count every composite, so Ready stays one click away.
    expect(screen.getByRole('button', { name: 'Total 2' }).getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByRole('button', { name: '1 Ready' })).not.toBeNull();
  });

  it('shows the Ready rows again when the user asks for them, which writes every status to the URL', async () => {
    saveCrossplaneSettings({ stuckThresholdMinutes: 10, hideReadyByDefault: true });
    const page = renderSettingsAndList([CREATING, READY]);
    expect([...(await listedRows()).keys()]).toEqual(['demo-app']);

    fireEvent.click(screen.getByRole('button', { name: 'Show Ready' }));

    expect([...rows().keys()]).toEqual(['demo-app', 'demo-app-healthy']);
    expect(page.search()).toContain('status=');
    expect(screen.queryByText(/hidden by the plugin setting/)).toBeNull();
  });

  it('shows the Ready rows of a URL that names a status, the Ready one included', async () => {
    saveCrossplaneSettings({ stuckThresholdMinutes: 10, hideReadyByDefault: true });
    renderSettingsAndList([CREATING, READY], '/crossplane?status=Ready');

    expect([...(await listedRows()).keys()]).toEqual(['demo-app-healthy']);
    expect(screen.queryByText(/hidden by the plugin setting/)).toBeNull();
  });

  it('says so when every composite is Ready and hidden', async () => {
    saveCrossplaneSettings({ stuckThresholdMinutes: 10, hideReadyByDefault: true });
    renderSettingsAndList([READY]);

    expect(await screen.findByText('Every composite resource is Ready, and hidden by the plugin setting.')).not.toBeNull();
    expect(rows()).toHaveLength(0);
  });
});

describe('useCrossplaneSettings in Headlamp', () => {
  /** What the fake store holds: nothing until something is saved, as in Headlamp's store. */
  let held: CrossplanePluginSettings | undefined;
  /** The settings the probe read at its last render. */
  let read: ReturnType<typeof useCrossplaneSettings> | undefined;
  const listeners = new Set<() => void>();
  const notify = () => listeners.forEach((listener) => listener());

  /** The settings the fake store holds, as a hook: the three methods of the SDK's class, checked against it with `satisfies`. */
  const store = {
    get: () => held,
    set(next: CrossplanePluginSettings | undefined) {
      held = next;
      notify();
    },
    useConfig: () => useHeld,
  } satisfies Pick<ConfigStore<CrossplanePluginSettings | undefined>, 'get' | 'set' | 'useConfig'>;

  function subscribe(listener: () => void) {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }

  function useHeld(): CrossplanePluginSettings | undefined {
    return useSyncExternalStore(subscribe, () => held);
  }

  /** Installs the fake store as `pluginLib.ConfigStore`, as Headlamp's page exposes the class, for one test. */
  function installConfigStore(): () => void {
    const previous = Reflect.get(globalThis, 'pluginLib');
    // A constructor that hands out the fake, whatever key it is built with.
    Reflect.set(globalThis, 'pluginLib', {
      ConfigStore: function FakeConfigStore() {
        return store;
      },
    });
    return () => {
      Reflect.set(globalThis, 'pluginLib', previous);
      listeners.clear();
      held = undefined;
    };
  }

  /** Renders a component that copies the settings `useCrossplaneSettings` reads into `read`, as the SDK's `useConfig` hook is followed. */
  function Probe() {
    read = useCrossplaneSettings();
    return null;
  }

  it("reads the settings from Headlamp's store, and again when they are saved to it", async () => {
    const restore = installConfigStore();
    try {
      held = { stuckThresholdMinutes: 3, hideReadyByDefault: true };
      renderWithTheme(<Probe />);
      expect(read).toEqual({ stuckThresholdMinutes: 3, hideReadyByDefault: true });

      saveCrossplaneSettings({ stuckThresholdMinutes: 12, hideReadyByDefault: false });

      await waitFor(() => expect(read).toEqual({ stuckThresholdMinutes: 12, hideReadyByDefault: false }));
      expect(store.get()).toEqual({ stuckThresholdMinutes: 12, hideReadyByDefault: false });
    } finally {
      restore();
    }
  });

  it('reads an out-of-range value of the store as its nearest valid one', () => {
    const restore = installConfigStore();
    try {
      // A value out of range, as a hand-edited store may hold.
      held = { ...DEFAULT_PLUGIN_SETTINGS, stuckThresholdMinutes: -2 };
      expect(readSettings()).toEqual({ stuckThresholdMinutes: 1, hideReadyByDefault: false });
    } finally {
      restore();
    }
  });

  it("hands each change to Headlamp's settings page through `onDataChange`, which saves it with its Save button", () => {
    const changes: unknown[] = [];
    const page = { stuckThresholdMinutes: 10, hideReadyByDefault: false };
    function HeadlampPage() {
      // What Headlamp's settings page does with `data` and `onDataChange`: holds the changes until Save.
      const [data, setData] = useState<CrossplanePluginSettings | undefined>(page);
      return (
        <CrossplaneSettings
          data={data}
          onDataChange={(next) => {
            changes.push(next);
            setData(normalizePluginSettings(next));
          }}
        />
      );
    }
    renderWithTheme(<HeadlampPage />);
    expect(thresholdField().value).toBe('10');

    fireEvent.change(thresholdField(), { target: { value: '2' } });
    fireEvent.click(hideReadySwitch());

    expect(changes).toEqual([
      { stuckThresholdMinutes: 2, hideReadyByDefault: false },
      { stuckThresholdMinutes: 2, hideReadyByDefault: true },
    ]);
  });
});

describe('registerCrossplaneSettings', () => {
  it('registers the settings page under the plugin id, with the Save button of Headlamp, when Headlamp offers registerPluginSettings', () => {
    const library = fakePluginLibrary();

    expect(registerCrossplaneSettings(library)).toBe(true);
    expect(library.pluginSettings).toHaveLength(1);
    expect(library.pluginSettings[0]?.[0]).toBe(PLUGIN_ID);
    expect(library.pluginSettings[0]?.[1]).toBe(CrossplaneSettings);
    // The page is a component Headlamp can render.
    expect(renderToStaticMarkup(<CrossplaneSettings />)).toContain('Stuck threshold (minutes)');
  });

  it('registers nothing, without throwing, in a Headlamp whose library has no registerPluginSettings', () => {
    const library = fakePluginLibrary();

    expect(registerCrossplaneSettings(withoutRegisterFunctions(library, 'registerPluginSettings'))).toBe(false);
    expect(library.pluginSettings).toEqual([]);
  });

  it('registers nothing for a library that is not an object', () => {
    expect(registerCrossplaneSettings(null)).toBe(false);
    expect(registerCrossplaneSettings(undefined)).toBe(false);
  });
});
