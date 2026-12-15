# AGENTS.md

`headlamp-crossplane-trace` is a Headlamp plugin for Crossplane v2: it shows why a composite resource (XR) is not Ready.

This file describes the v0.2 conventions. The `package.json` scripts run the v0.2 toolchain listed under "Toolchain" and "Checks"; the layout is still the v0.1 one listed under "Layout today" until the layout migration slices land, new code goes in the v0.2 directories below, and the rules apply from now on.

## Layout (v0.2 target)

| Directory | Holds | May import |
| --- | --- | --- |
| `src/trace/` | Pure trace logic: `discover.ts` (composite kinds from XRDs), `build.ts` (the trace tree), `status.ts` (the status model). | TypeScript only: no React, no Headlamp. |
| `src/diagnose/` | Pure diagnosis: turns a trace into the explanation shown to the user. | TypeScript and `src/trace/` only: no React, no Headlamp. |
| `src/data/` | Every Headlamp API access: list, get and watch calls, and the mapping of API errors to statuses. | Headlamp SDK. |
| `src/headlamp/` | Runtime capability gating: `capabilities.ts`, and `headlamp-ext.d.ts` for the types the SDK does not export yet. | Headlamp SDK. |
| `src/ui/` | React views and the shared design tokens (`theme.ts`, `StatusBadge`). | React, MUI from Headlamp's lib, types from `src/trace/` and `src/diagnose/`. |
| `src/integrations/` | Headlamp integrations: sidebar entry, routes and the map source. | Headlamp SDK, `src/ui/`, `src/data/`. |
| `fixtures/` | Cluster object sets (`healthy`, `failing-managed`, `missing-ref`) used by unit tests and stories. | |
| `.storybook/` | Storybook configuration and stories. | |

### Layout today (v0.1, until the migration slices)

- `src/index.tsx`: Headlamp plugin entrypoint (`initialize`).
- `src/trace/`: `types.ts`, `discover.ts`, `build.ts` and the v0.1 `rollup.ts`.
- `src/xr/`: React UI for the XR list and trace view, and the Headlamp API reader in `src/xr/headlamp.ts`. Becomes `src/ui/`, `src/data/` and `src/integrations/`.
- `src/map/`: the Headlamp map source and the SVG topology diagram. Becomes `src/integrations/` and `src/ui/`.
- `src/ui/`: `theme.ts` and `StatusBadge.tsx`, the start of the shared design system.

## Toolchain (v0.2)

- Built with the official `@kinvolk/headlamp-plugin` 0.14 toolchain. Its scripts, exposed in `package.json`, are `build`, `start`, `package`, `tsc`, `lint`, `test` and `storybook-build`. No custom Vite or Vitest config: `npm run build` and `npm run test` use the Vite config the toolchain ships, which builds `src/index.tsx` into `dist/main.js` as a UMD module that takes React from `pluginLib` and calls `initialize()` while Headlamp evaluates it.
- `npm run lint` is the toolchain's `headlamp-plugin lint` (`src/`, ESLint 8 with the `eslintConfig` key of `package.json`), followed by the same ESLint run over `.storybook/`, which the toolchain's command does not reach. `npm run storybook` and `npm run storybook-build` run Storybook 9 on the repository's own `.storybook/` config, because the toolchain's Storybook config only finds stories under `src/`; `storybook-build` stays for CI.
- React 18, the version Headlamp ships, in `devDependencies` only.
- MUI 5 from Headlamp's lib at runtime (`pluginLib`); the plugin does not bundle `@mui/*` or `@emotion/*`.
- Node 24, pinned in `mise.toml`; `mise install` sets it up.
- No new runtime dependency without saying why in the pull request.

## Checks

The commands below are the ones `package.json` runs. CI and the sandbox checks run the first four.

```sh
npm ci
npm run tsc             # typecheck, no emit
npm run lint            # ESLint, zero warnings allowed
npm run test            # Vitest, includes a smoke test over fixtures/*.json and a load test of the bundle
npm run storybook-build # static Storybook in storybook-static/
npm run build           # Headlamp plugin bundle in dist/main.js
npm run package         # headlamp-crossplane-trace-<version>.tar.gz, for Headlamp's plugins directory
```

## Conventions

- Logic goes in `src/trace/` and `src/diagnose/` as pure functions, tested against the fixtures; both directories import no React and no Headlamp, not even as types. Time comes from an injected clock. Components in `src/ui/` stay thin.
- Headlamp API access lives in `src/data/` only, behind the capability checks in `src/headlamp/capabilities.ts`.
- A fake Headlamp object in a test or a story is typed against `@kinvolk/headlamp-plugin` or `src/headlamp-ext.d.ts` and checked with `satisfies`. Never copy a Headlamp type by hand or cast a fake with `as`.
- Statuses are evaluated in order in `src/trace/status.ts`: Missing (404), Forbidden (403; any other API error gives Unknown with the error text), Paused, Deleting (v0.3), Failing, Stuck (past the stuck threshold, 10 minutes by default), Progressing (at or below it), Ready, Unknown. A resource whose `observedGeneration` is below `metadata.generation` is marked stale.
- Crossplane v2.5: the CLI is `crossplane resource trace`. Both `Namespaced` and `Cluster` XRD scopes are traced through `spec.crossplane.resourceRefs`; a `Cluster` XR's refs carry `namespace`, and a `LegacyCluster` definition is skipped with a notice. No Crossplane v1 or claim code path. `Secret` data is never read; secrets appear as metadata only.
- Commit and open the pull request before taking Storybook or Playwright screenshots; push the screenshots as a follow-up.
- Lint covers `src/`, `.storybook/` and the config files.
