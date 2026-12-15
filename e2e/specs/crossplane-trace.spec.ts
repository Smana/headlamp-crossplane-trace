/**
 * The Playwright suite of the plugin. The tests are in `./crossplane-trace.playwright.ts`.
 *
 * This file decides who loads them. The root `npm run test` (Vitest) collects
 * every `*.spec.ts` in the repository, this one included, with the root's
 * dependencies, which do not include Playwright. Vitest marks the environment
 * with `VITEST=true`; under it this file registers one skipped test and
 * nothing else, so the root run stays green and its report says why. Under
 * Playwright it loads the suite: run it with `npm test` in `e2e/`, against the
 * Headlamp that `e2e/headlamp.sh` starts (see `e2e/README.md`).
 *
 * `vitest` resolves because it is a dependency of the root package, whose
 * dependencies `e2e/headlamp.sh` needs installed anyway.
 */

// A module, so that the dynamic imports below may be awaited at the top level.
export {};

if (process.env.VITEST) {
  const { test } = await import('vitest');
  test.skip('crossplane-trace.spec.ts is a Playwright suite: run it with `npm test` in e2e/', () => {});
} else {
  await import('./crossplane-trace.playwright');
}
