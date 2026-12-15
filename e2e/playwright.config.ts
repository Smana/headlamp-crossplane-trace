import { defineConfig } from '@playwright/test';

/**
 * Playwright configuration of the plugin's end-to-end specs.
 *
 * The specs run against the Headlamp that `e2e/headlamp.sh` starts: the
 * official container of version `0.45.0` or `0.46.0`, on
 * http://127.0.0.1:4466, with the packaged plugin in its plugins directory
 * and the kind cluster of `e2e/setup.sh` behind it. Nothing here starts or
 * stops either: the scripts do, so the same specs run on a laptop and in CI.
 *
 * Settings, all environment variables:
 *
 * - `HEADLAMP_URL`: where Headlamp answers. Default `http://127.0.0.1:4466`,
 *   the port `e2e/headlamp.sh` publishes.
 * - `HEADLAMP_CLUSTER`: the cluster name in Headlamp's URLs, `/c/<cluster>/`.
 *   By default the specs read it from Headlamp, which opens its only cluster
 *   by itself; set it when Headlamp has more than one.
 * - `HEADLAMP_VERSION`: the version under test, `0.45.0` or `0.46.0`. Only
 *   recorded in the report; no spec branches on it.
 */

const DEFAULT_URL = 'http://127.0.0.1:4466';

export default defineConfig({
  testDir: './specs',
  // The cluster is shared and small: one browser at a time keeps the traces
  // the specs load free of each other's timing.
  fullyParallel: false,
  workers: 1,
  forbidOnly: Boolean(process.env.CI),
  retries: process.env.CI ? 2 : 0,
  reporter: process.env.CI ? [['list'], ['html', { open: 'never' }]] : 'list',
  // A test loads several pages of a Headlamp that reads a live cluster.
  timeout: 90_000,
  use: {
    baseURL: process.env.HEADLAMP_URL ?? DEFAULT_URL,
    // Headlamp's sidebar and the map's controls need the width of a laptop.
    viewport: { width: 1440, height: 900 },
    navigationTimeout: 60_000,
    actionTimeout: 15_000,
    trace: 'on-first-retry',
    screenshot: 'only-on-failure',
    video: 'off',
  },
  expect: {
    timeout: 30_000,
  },
  projects: [{ name: 'chromium', use: { browserName: 'chromium' } }],
  metadata: {
    headlampUrl: process.env.HEADLAMP_URL ?? DEFAULT_URL,
    headlampVersion: process.env.HEADLAMP_VERSION ?? 'unset',
  },
});
