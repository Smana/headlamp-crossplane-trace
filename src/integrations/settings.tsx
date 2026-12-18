import { useMemo, useState, useSyncExternalStore } from 'react';
import { Box, FormControlLabel, Switch, TextField, Typography } from '@mui/material';
import type { ConfigStore } from '@kinvolk/headlamp-plugin/lib/plugin/configStore';
import type { PluginSettingsDetailsProps } from '@kinvolk/headlamp-plugin/lib/plugin/registry';
import { hasRegisterPluginSettings, type HeadlampRegistry } from '../headlamp/capabilities';
import { DEFAULT_STUCK_THRESHOLD_MS } from '../trace/status';
import { fontSans } from '../ui/theme';

/**
 * The plugin's settings: how long a composite resource may stay not Ready
 * before it is `Stuck`, and whether the list hides `Ready` composites until
 * the user asks for them.
 *
 * Inside Headlamp the settings live in Headlamp's `ConfigStore`, under the
 * plugin's id: `registerCrossplaneSettings` adds `CrossplaneSettings` to
 * Headlamp's plugin settings page, which saves what the component hands to
 * its `onDataChange`. Anywhere else (Storybook, tests, a Headlamp without
 * `ConfigStore`), the settings live in memory, where `saveCrossplaneSettings`
 * puts them, and the defaults apply until something does.
 *
 * Every colour comes from Headlamp's MUI theme, as in the plugin's pages.
 */

/** The id Headlamp files the plugin under, which is also the key of its settings in Headlamp's `ConfigStore`. */
export const PLUGIN_ID = 'headlamp-crossplane-trace';

/** The plugin's settings, as Headlamp stores them. */
export interface CrossplanePluginSettings {
  /** How long a composite resource may stay not failing and not Ready before it is `Stuck`; one minute at the least. */
  stuckThresholdMinutes: number;
  /** Whether the composite resource list leaves out `Ready` composites while the URL names no status to show. */
  hideReadyByDefault: boolean;
}

/** A minute in milliseconds. */
const MS_PER_MINUTE = 60_000;

/** The smallest stuck threshold a user can set, in minutes. */
export const MIN_STUCK_THRESHOLD_MINUTES = 1;

/** The defaults, when nothing was saved: the ten minutes of `DEFAULT_STUCK_THRESHOLD_MS`, and every composite listed. */
export const DEFAULT_PLUGIN_SETTINGS: Readonly<CrossplanePluginSettings> = Object.freeze({
  stuckThresholdMinutes: DEFAULT_STUCK_THRESHOLD_MS / MS_PER_MINUTE,
  hideReadyByDefault: false,
});

/**
 * `value` as settings: each field of `value` when it is valid, and its
 * default otherwise. A stuck threshold that is not a finite number is the
 * default, and one below `MIN_STUCK_THRESHOLD_MINUTES` is raised to it.
 * `hideReadyByDefault` is `true` only for `true`. Pure.
 */
export function normalizePluginSettings(value: unknown): CrossplanePluginSettings {
  const raw = typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
  const minutes = raw.stuckThresholdMinutes;
  return {
    stuckThresholdMinutes:
      typeof minutes !== 'number' || !Number.isFinite(minutes)
        ? DEFAULT_PLUGIN_SETTINGS.stuckThresholdMinutes
        : Math.max(MIN_STUCK_THRESHOLD_MINUTES, minutes),
    hideReadyByDefault: raw.hideReadyByDefault === true,
  };
}

/** The stuck threshold of `settings` in milliseconds, the unit `status` of `src/trace/status.ts` takes. */
export function stuckThresholdMs(settings: CrossplanePluginSettings): number {
  return normalizePluginSettings(settings).stuckThresholdMinutes * MS_PER_MINUTE;
}

/** The SDK's `ConfigStore` of this plugin's settings, as the SDK declares it. Only its type is imported: the module itself is never evaluated here, as it needs Headlamp's store. */
type SdkConfigStore = ConfigStore<CrossplanePluginSettings>;

/**
 * Headlamp's `ConfigStore` for the plugin's settings, or `null` outside
 * Headlamp and in a Headlamp whose library does not expose `ConfigStore`.
 * The class is read from `globalThis.pluginLib` when a reader needs it, never
 * imported, and a library member that is not a constructor is none.
 */
function headlampConfigStore(): Pick<SdkConfigStore, 'get' | 'set' | 'useConfig'> | null {
  const lib: unknown = Reflect.get(globalThis, 'pluginLib');
  const constructor = typeof lib === 'object' && lib !== null ? Reflect.get(lib, 'ConfigStore') : undefined;
  if (typeof constructor !== 'function') {
    return null;
  }
  try {
    // Narrows the type: the SDK's own constructor, checked to be a function above.
    return new (constructor as typeof ConfigStore<CrossplanePluginSettings>)(PLUGIN_ID);
  } catch {
    // A library whose ConfigStore cannot be built, as one without a Redux store, gives the in-memory settings.
    return null;
  }
}

/** The settings outside Headlamp: `undefined` until something saves, which reads as the defaults. */
let memorySettings: CrossplanePluginSettings | undefined;
const memoryListeners = new Set<() => void>();

function subscribeMemory(listener: () => void): () => void {
  memoryListeners.add(listener);
  return () => {
    memoryListeners.delete(listener);
  };
}

/** The in-memory settings, as a hook: the defaults until `saveCrossplaneSettings` runs, then what it saved. */
function useMemorySettings(): unknown {
  return useSyncExternalStore(subscribeMemory, () => memorySettings, () => memorySettings);
}

/**
 * Saves `settings` for every reader of `useCrossplaneSettings`: in Headlamp's
 * `ConfigStore` inside Headlamp, in memory anywhere else. The settings are
 * normalised first, so a reader never sees a threshold below one minute.
 */
export function saveCrossplaneSettings(settings: CrossplanePluginSettings): void {
  const next = normalizePluginSettings(settings);
  const store = headlampConfigStore();
  if (store) {
    store.set(next);
    return;
  }
  memorySettings = next;
  memoryListeners.forEach((listener) => listener());
}

/**
 * The plugin's settings, as they are saved: Headlamp's `ConfigStore` of the
 * plugin inside Headlamp, the in-memory settings anywhere else. The result
 * is normalised, so a value Headlamp stored that is out of range reads as
 * its nearest valid one, and it keeps its identity until the saved settings
 * change.
 */
export function useCrossplaneSettings(): CrossplanePluginSettings {
  const store = headlampConfigStore();
  // One hook, chosen by the environment the component first renders in: Headlamp's store's, or the in-memory one.
  const useRaw = store ? store.useConfig() : useMemorySettings;
  const raw = useRaw();
  return useMemo(() => normalizePluginSettings(raw), [raw]);
}

/**
 * The plugin's settings page for Headlamp, as `registerPluginSettings` shows
 * it: a number field for the stuck threshold in minutes, and a switch for
 * hiding `Ready` composites by default. Every change is handed to
 * `onDataChange`, which Headlamp's page saves with its Save button; rendered
 * without one (a story, a test), the component saves each change itself.
 * `data` is what Headlamp's page holds; without it, the component reads the
 * saved settings itself.
 */
export function CrossplaneSettings({ data, onDataChange }: PluginSettingsDetailsProps) {
  const saved = useCrossplaneSettings();
  const shown = useMemo(() => normalizePluginSettings(data ?? saved), [data, saved]);
  /** The minutes as typed, until the field loses focus: an empty or too small value is not replaced under the user's hands. */
  const [draft, setDraft] = useState<string | null>(null);
  const typed = draft === null ? shown.stuckThresholdMinutes : draft.trim() === '' ? Number.NaN : Number(draft);

  const commit = (next: CrossplanePluginSettings) => {
    const normalised = normalizePluginSettings(next);
    if (onDataChange) {
      onDataChange(normalised);
    } else {
      saveCrossplaneSettings(normalised);
    }
  };

  return (
    <Box component="div" sx={styles.form}>
      <TextField
        type="number"
        size="small"
        label="Stuck threshold (minutes)"
        helperText={
          Number.isNaN(typed)
            ? 'Enter a number of minutes, 1 or more.'
            : typed < MIN_STUCK_THRESHOLD_MINUTES
              ? `At least ${MIN_STUCK_THRESHOLD_MINUTES} minute: the threshold is saved as ${MIN_STUCK_THRESHOLD_MINUTES}.`
              : 'A composite resource that is not Ready for longer than this is Stuck instead of Progressing.'
        }
        inputProps={{ min: MIN_STUCK_THRESHOLD_MINUTES, step: 1 }}
        value={draft ?? String(shown.stuckThresholdMinutes)}
        onChange={(event) => {
          setDraft(event.target.value);
          const minutes = event.target.value.trim() === '' ? Number.NaN : Number(event.target.value);
          if (!Number.isNaN(minutes)) {
            commit({ ...shown, stuckThresholdMinutes: minutes });
          }
        }}
        onBlur={() => setDraft(null)}
        sx={styles.field}
      />
      <FormControlLabel
        control={
          <Switch
            checked={shown.hideReadyByDefault}
            onChange={(event) => commit({ ...shown, hideReadyByDefault: event.target.checked })}
            name="hideReadyByDefault"
          />
        }
        label="Hide Ready XRs by default"
        sx={styles.switch}
      />
      <Typography component="p" variant="body2" sx={styles.hint}>
        With the switch on, the composite resource list leaves out the composites that are Ready until you choose Ready, or
        every status, in its filter.
      </Typography>
    </Box>
  );
}

const styles = {
  form: { display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: 2, fontFamily: fontSans, maxWidth: 480 },
  field: { width: 280 },
  switch: { marginRight: 0 },
  hint: { color: 'text.secondary' },
};

/** The SDK's registry module: the `registerPluginSettings` the settings page is registered through. */
type RegistryModule = typeof import('@kinvolk/headlamp-plugin/lib/plugin/registry');

/**
 * Registers the settings page with Headlamp's `registerPluginSettings`, under
 * the plugin's id and with Headlamp's Save button, and returns `true`. A
 * Headlamp whose library has no `registerPluginSettings` (checked with
 * `hasRegisterPluginSettings`, as every registration of this plugin is)
 * registers nothing, and `false` is returned: the plugin's pages keep the
 * default settings, and nothing throws.
 */
export function registerCrossplaneSettings(registry: HeadlampRegistry): boolean {
  if (!hasRegisterPluginSettings(registry)) {
    return false;
  }
  // Narrows the type: `hasRegisterPluginSettings` has already answered `false` for anything but an object.
  if (typeof registry !== 'object' || registry === null) {
    return false;
  }
  const { registerPluginSettings } = registry as Pick<RegistryModule, 'registerPluginSettings'>;
  registerPluginSettings(PLUGIN_ID, CrossplaneSettings, true);
  return true;
}
