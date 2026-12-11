# AGENTS.md

`headlamp-crossplane-trace` is a Headlamp plugin for Crossplane v2: it shows why a composite resource (XR) is not Ready.

## Layout

- `src/index.tsx`: Headlamp plugin entrypoint (`initialize`).
- `src/trace/`: pure functions that turn cluster objects into a trace tree and roll up conditions. No React, no Headlamp imports.
- `src/xr/`: React UI for the XR list and trace view.
- `src/map/`: the Headlamp map source built from a trace.
- `fixtures/`: cluster object sets (`healthy`, `failing-managed`, `missing-ref`) used by unit tests and stories.
- `.storybook/`: Storybook configuration and stories.
- `vite.plugin.config.ts`: the `npm run build` config that bundles `src/index.tsx` into `dist/main.js`, the file Headlamp loads, and writes `dist/package.json`, the manifest Headlamp checks a plugin against.

## Checks

Run all five before pushing; CI and the sandbox checks run the first four:

```sh
npm ci
npm run tsc             # typecheck, no emit
npm run lint            # ESLint, zero warnings allowed
npm run test            # Vitest, includes a smoke test over fixtures/*.json and a load test of the bundle
npm run storybook-build # static Storybook in storybook-static/
npm run build           # Headlamp plugin bundle in dist/main.js, and its manifest in dist/package.json
```

Node is pinned in `mise.toml`; `mise install` sets it up.

## Conventions

- Put logic in `src/trace/` as pure functions and test it against the fixtures; keep components in `src/xr/` thin.
- Lint covers `src/`, `.storybook/` and the config files.
