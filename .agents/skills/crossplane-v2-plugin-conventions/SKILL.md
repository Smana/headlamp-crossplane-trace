---
name: crossplane-v2-plugin-conventions
description: "Conventions for changing this Headlamp plugin for Crossplane v2. Use when editing src/, fixtures/ or .storybook/ or before opening a PR: keep src/trace/ and src/diagnose/ free of React and Headlamp imports, type fakes with satisfies against the Headlamp SDK, trace Namespaced and Cluster composites through spec.crossplane.resourceRefs (no claims), commit and open the PR before screenshots, and pass the npm checks."
metadata:
  maku-roles: "implementer reviewer"
---

# Crossplane v2 Headlamp plugin conventions

`AGENTS.md` states the layout, the check commands and the purity rule. This
skill adds what a run could not find there: the v0.2 toolchain, the `src/`
layers and what each one may import, the status model, the Crossplane v2.5
facts the trace relies on, how fakes must be typed, and the order of work
(commit and pull request before screenshots).

Read `AGENTS.md` first for the map of the repository, then follow the steps
below in order. They apply to any change under `src/`, `fixtures/` or
`.storybook/`, and to reviewing one.

Until the toolchain migration slice (2.1) lands, the repository still runs
the v0.1 scripts in `package.json` (`tsc`, `lint`, `test`,
`storybook-build`, `build` on `vite.plugin.config.ts`). Everything below that
names an `@kinvolk/headlamp-plugin` script is the target: when a script does
not exist yet, run its v0.1 equivalent and say so in the pull request.

## 1. Target toolchain: `@kinvolk/headlamp-plugin` 0.14

The v0.2 plugin is built with the official Headlamp plugin toolchain, not a
custom Vite config. `vite.plugin.config.ts` and the hand-written
`dist/package.json` manifest go away once slice 2.1 migrates the scripts.

- Scripts, provided by `@kinvolk/headlamp-plugin` 0.14 and exposed through
  `package.json`: `build`, `start`, `package`, `tsc`, `lint`, `test` and
  `storybook`. No other build path is added.
- React 18, matching the version Headlamp ships. React 19 is not used.
- MUI 5 comes from Headlamp's lib at runtime (`pluginLib` from
  `@kinvolk/headlamp-plugin`). Do not add `@emotion/*` or `@mui/*` as
  dependencies of the plugin.
- Node 24, pinned in `mise.toml`; `mise install` sets it up.
- No new runtime dependency without saying why in the pull request. A dev
  dependency that only supports a check is fine.

## 2. Layers of `src/` and what each may import

| Directory | Holds | May import |
| --- | --- | --- |
| `src/trace/` | Pure trace logic: `discover.ts` (composite kinds from XRDs), `build.ts` (the tree), `status.ts` (the status model). | TypeScript and its own files only. |
| `src/diagnose/` | Pure diagnosis: turns a trace into the explanation shown to the user. | TypeScript and `src/trace/` only. |
| `src/data/` | Every Headlamp API access: list, get and watch calls, error to status mapping. | Headlamp SDK. |
| `src/headlamp/` | Runtime capability gating: `capabilities.ts` and `headlamp-ext.d.ts`, the types the SDK does not export yet. | Headlamp SDK. |
| `src/ui/` | React views and the shared design tokens. | React, MUI from Headlamp's lib, `src/trace/` and `src/diagnose/` types. |
| `src/integrations/` | Headlamp integrations: sidebar entry, routes, the map source. | Headlamp SDK, `src/ui/`, `src/data/`. |

`src/xr/` and `src/map/` are the v0.1 names of `src/ui/` and
`src/integrations/`; new code goes in the v0.2 directories even while the old
ones exist.

### Purity rule

`src/trace/` and `src/diagnose/` contain no React and no Headlamp import, not
even a type-only one. Every function there is pure: cluster objects and events
go in, a new tree, status or explanation comes out, nothing is mutated, and
nothing reads the clock, the DOM or the cluster. Time comes in as an injected
clock. Check both directories:

```sh
grep -rnE "from ['\"](react|react-dom|@kinvolk/headlamp-plugin|@headlamp-k8s|@mui)" src/trace/ src/diagnose/
```

No output is a pass. To pass a Headlamp object across the boundary, map it to
a plain object in `src/data/` first.

Test each new function in a file next to it (`src/trace/status.test.ts`).
Vitest only runs test files under `src/`. Load fixtures the way
`src/trace/build.test.ts` does, and add a purity test that compares
`JSON.stringify` of the arguments before and after the call.

### Typed fakes

A fake Headlamp object in a test or a story is typed against the SDK's types
(`@kinvolk/headlamp-plugin`) or, when the SDK does not export the type yet,
against `src/headlamp-ext.d.ts`, and checked with `satisfies`:

```ts
import type { PluginLib } from '@kinvolk/headlamp-plugin';

const fakePluginLib = {
  /* only the members the test needs */
} satisfies Partial<PluginLib>;
```

Never hand-copy a Headlamp type into a test file or cast a fake with `as`. A
copied shape drifts silently from the SDK; `satisfies` fails `npm run tsc`
when it does.

## 3. Status model

`src/trace/status.ts` evaluates the status of the composite and of each
composed resource in this order; the first match wins.

| # | Status | When |
| --- | --- | --- |
| 1 | `Missing` | The API returned 404. |
| 2 | `Forbidden` | The API returned 403. Any other API error gives `Unknown` with the error text. |
| 3 | `Paused` | The object carries the `crossplane.io/paused` annotation (the reconciler is paused). |
| 4 | `Deleting` | `metadata.deletionTimestamp` is set. Shown from v0.3; until then it falls through. |
| 5 | `Failing` | A condition of a failing type has status `False`. |
| 6 | `Stuck` | Not failing, not Ready, and the time since the last transition is greater than the stuck threshold. The threshold defaults to 10 minutes and the clock is injected, so a test can move time. |
| 7 | `Progressing` | Not failing, not Ready, and the time since the last transition is at or below the threshold. |
| 8 | `Ready` | The Ready condition has status `True`. |
| 9 | `Unknown` | None of the above, for example no Ready condition yet. |

Independently of the status, a resource whose condition
`observedGeneration` is lower than the object's `metadata.generation` is
marked stale: the reported status describes an older spec and the next
reconcile may change it. The stale marker is a flag on the status, not a
status of its own.

The v0.1 statuses of `src/trace/rollup.ts` (`missing`, `not-readable`,
`failing`, `unknown`, `ready`) are replaced by this model when slice 2.4
lands. Until then, new code that needs a status reads the v0.1 rollup and
must not add a third vocabulary.

## 4. Crossplane v2.5 facts

- The CLI command is `crossplane resource trace`. `crossplane beta trace`
  no longer exists; do not mention it in UI text or docs as a way to try the
  trace.
- A composite resource definition has a `spec.scope` of `Namespaced` or
  `Cluster`. The plugin traces both.
  - A `Namespaced` XR links to its composed resources through
    `spec.crossplane.resourceRefs`. Each entry has `apiVersion`, `kind` and
    `name`, and no `namespace`: a composed resource is looked up in the
    composite's own namespace.
  - A `Cluster` XR carries `namespace` on each `resourceRefs` entry. Read it
    and look the composed resource up there; do not assume the composite's
    namespace.
  - A definition with scope `LegacyCluster` is skipped with a notice in the
    list, so the user knows why its composites are not shown.
- Do not add code for Crossplane v1 or claims: no `spec.resourceRefs` at the
  top level, no `spec.claimRef`, no `crossplane.io/claim-name` label.
- Never read `Secret` data. Connection secrets appear in the trace as
  metadata only (name, namespace, kind), never with `.data`.
- `Responsive=False` with reason `WatchCircuitOpen` is a transient
  condition of the managed resource controller, not a failure of the
  resource; the status model reports it as `Progressing`/`Unknown` with the
  reason, never as `Failing`.
- A composed resource is Ready only when the composition function sets its
  condition through `READY_TRUE`. A composed resource without such a
  condition is `Unknown`, not `Ready`.

Composed resources carry the label `crossplane.io/composite` with the
composite's name and a `metadata.ownerReferences` entry whose `uid` is the
composite's. `buildTrace` follows both, so pass it every object you listed.

`buildTrace(root, objects, events, unreadableIds)` keeps a reference whose
object is absent as a child: its `presence` is `'missing'`, or
`'not-readable'` when its id is in `unreadableIds`. Pass the ids of objects
the cluster did not return because of RBAC.

## 5. Fixtures and stories

The fixtures share one composite, the `App` named `demo-app` in namespace
`demo`, with four references: Deployment, HTTPRoute, ServiceAccount and
Service.

- `fixtures/healthy.json`: every child is Ready.
- `fixtures/failing-managed.json`: the `Deployment` named `demo-app` is
  failing, and its Warning event supplies the reason.
- `fixtures/missing-ref.json`: the `HTTPRoute` object is absent.

A new fixture keeps the `description`, `objects` and `events` keys, and
its objects are typed against `src/trace/types.ts`, not a local copy.
`src/fixtures.test.ts` asserts the exact list of fixture file names, so
update it and the list in `README.md` together.

Stories live directly in `.storybook/` (the `stories` pattern is not
recursive), with titles prefixed `Crossplane Trace/`. After a Storybook
build, confirm the story id is listed in the index.json of the output
directory; a skipped story does not fail the build.

## 6. Commit and open the pull request before screenshots

The order of work for a UI change is fixed:

1. Make the change, add or update the story and the unit tests.
2. Run the checks of step 7.
3. Commit and push, then open the pull request (or update it).
4. Only then start Storybook on loopback, read the story by accessibility
   snapshot and take the screenshots.
5. Commit and push the screenshots as a follow-up commit, and update the
   pull request body with the result.

A screenshot is evidence attached to a pull request, never a reason to hold
one back. If the sandbox stops after the screenshots, the pull request
already exists with the code and the checks.

To read a story on loopback:

```sh
npm run storybook -- --host 127.0.0.1 --port 6006 --ci --no-version-updates
```

Open the story alone at
`http://127.0.0.1:6006/iframe.html?id=<story-id>&viewMode=story`, take the
accessibility snapshot first, then one screenshot in light and one in dark
colour scheme. Stop the server by its process id before finishing; do not
kill it with a pattern search over command lines.

## 7. Run the checks before pushing

`AGENTS.md` lists the current commands. On the v0.2 toolchain they are:

```sh
npm run tsc
npm run lint
npm run test
npm run storybook
```

What fails most often:

- `npm run tsc` reports an unused local or parameter, because both are
  errors in `tsconfig.json`. It also covers stories in `.storybook/` and
  every `satisfies` on a fake.
- `npm run lint` allows zero warnings. `react-hooks/exhaustive-deps` is an
  error.
- `npm run test` includes `src/fixtures.test.ts`, which fails when a
  fixture file is added or renamed without updating the expected list.
- A Storybook build succeeds even when a story was skipped. Check the story
  id in the index.json of the output directory.

To run a single step in the sandbox while fixing one failure:

```sh
agent-checks --step tsc
```

The step names are `npm-install`, `tsc`, `lint`, `test` and
`storybook-build`. A single step's result is evidence for a fix, not a
verdict: run the full set once on the head before pushing, and leave CI as
the judge.

## Checklist

- [ ] The grep in step 2 prints nothing for `src/trace/` and `src/diagnose/`.
- [ ] New logic is a pure function in `src/trace/` or `src/diagnose/`, with a fixture test and a purity test, and time comes from an injected clock.
- [ ] Headlamp API access is in `src/data/` only, behind the capability checks of `src/headlamp/capabilities.ts`.
- [ ] Every fake is typed against `@kinvolk/headlamp-plugin` or `src/headlamp-ext.d.ts` and checked with `satisfies`.
- [ ] The trace follows `spec.crossplane.resourceRefs` for `Namespaced` and `Cluster` scopes; no claim or v1 path was added; no `Secret` data is read.
- [ ] The pull request is open before any screenshot was taken.
- [ ] Every check in `AGENTS.md` passes on the head.
- [ ] A new or renamed fixture is listed in `src/fixtures.test.ts` and `README.md`.
