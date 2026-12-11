---
name: crossplane-v2-plugin-conventions
description: "Conventions for changing this Headlamp plugin for Crossplane v2. Use when editing src/, fixtures/ or .storybook/ or before opening a PR: keep src/trace/ free of React and Headlamp imports, trace namespaced composites through spec.crossplane.resourceRefs (no claims), prove UI changes with fixture-backed Storybook stories and loopback screenshots, and pass the four npm checks."
metadata:
  maku-roles: "implementer reviewer"
---

# Crossplane v2 Headlamp plugin conventions

`AGENTS.md` states the layout, the four check commands and the one-line rule
"logic in `src/trace/`, thin components". `README.md` says what each fixture
shows. This skill adds what a run could not find there: how to check each rule,
where stories must live, how a story loads a fixture, the shape of a Crossplane
v2 composite, and the loopback screenshot loop.

Read `AGENTS.md` first for the map of the repository, then follow the steps
below in order. They apply to any change under `src/`, `fixtures/` or
`.storybook/`, and to reviewing one.

## 1. Keep `src/trace/` pure TypeScript

Every decision made from cluster objects belongs in `src/trace/` as a pure
function: cluster objects and events go in, a new tree or rollup comes out,
nothing is mutated, and nothing reads the clock, the DOM or the cluster.
Components stay thin: they receive a `TraceNode` or a `RolledUpNode` and render
it. The existing modules are the pattern to copy:

- `src/trace/types.ts` describes only the fields the trace reads. Each interface
  ends with an index signature such as `[extra: string]: unknown`, so a live
  object is accepted without a generated client library.
- `src/trace/build.ts` turns objects into a tree with `buildTrace` and names
  each node with `nodeId`.
- `src/trace/rollup.ts` turns that tree into one status per node with `rollup`.

Check that the directory has no React or Headlamp import:

```sh
grep -rnE "from ['\"](react|react-dom|@headlamp-k8s|@mui)" src/trace/
```

No output is a pass. A type-only import counts too: move the type into
`src/trace/types.ts` or pass a plain object across the boundary. `package.json`
lists no Headlamp package today, so a Headlamp import also fails `npm run tsc`
until the entrypoint slice adds one; the grep stays the rule either way.

Test each new function in a file next to it. Vitest only runs test files
under `src/`, named like `src/trace/build.test.ts`. Load fixtures the way
`src/trace/build.test.ts` and `src/trace/rollup.test.ts` do, and add a purity
test that compares `JSON.stringify` of the arguments before and after the call.

## 2. Target Crossplane v2 namespaced composites, not claims

A composite resource (XR) in Crossplane v2 is a namespaced object. Its
`apiVersion` is the group and version of its definition, its `metadata.namespace`
is set, and it links to its composed resources through
`spec.crossplane.resourceRefs`. Each entry has `apiVersion`, `kind` and `name`;
it has no `namespace`, because a composed resource is looked up in the
composite's own namespace. This is the `ResourceRef` and `K8sObject` shape in
`src/trace/types.ts`.

Do not add code for Crossplane v1 or claims. None of these appear in a v2
trace:

- `spec.resourceRefs` at the top level of the spec, the v1 location;
- `spec.claimRef`, or the crossplane.io/claim-name label on a composite;
- cluster-scoped composites, which belong to the classic (claim) flow.

Composed resources carry the label crossplane.io/composite with the
composite's name and a `metadata.ownerReferences` entry whose `uid` is the
composite's. `buildTrace` follows both, so pass it every object you listed.

`buildTrace(root, objects, events, unreadableIds)` keeps a reference whose
object is absent as a child: its `presence` is `'missing'`, or
`'not-readable'` when its id is in `unreadableIds`. Pass the ids of objects
the cluster did not return because of RBAC, so the user is told about
permissions rather than about a deleted object.

All three fixtures share one composite, the `App` named `demo-app` in
namespace `demo`, with four references: Deployment, HTTPRoute, ServiceAccount
and Service.

- `fixtures/healthy.json`: every child is Ready, and `rollup` finds no failing leaf.
- `fixtures/failing-managed.json`: the `Deployment` named `demo-app` is failing, and its Warning event supplies the reason, `Failed to pull image ...`.
- `fixtures/missing-ref.json`: the `HTTPRoute` object is absent, so the `HTTPRoute` named `demo-app` is `'missing'` with reason `NotFound`.

When a change needs a new fixture, keep this shape and the `description`,
`objects` and `events` keys. `src/fixtures.test.ts` asserts the exact list of
fixture file names, so update it and the fixture list in `README.md` together.

## 3. Prove UI changes with stories against the fixtures

A React component in the composite resource list or the trace view is verified
without a cluster: a Storybook story renders it from a fixture, and the page is
read on loopback.

### Where a story must live

- Put stories directly in `.storybook/`, named like the existing
  `.storybook/Placeholder.stories.tsx`. The `stories` pattern in
  `.storybook/main.ts` is relative to that directory and is not recursive. A
  story under `src/`, or in a subdirectory of `.storybook/`, is skipped without
  an error and the build still succeeds.
- Story ids come from the story title. The title Crossplane Trace/Placeholder
  gives the id `crossplane-trace-placeholder--default`. Use the same
  "Crossplane Trace/" prefix, with PascalCase names for the component and the
  story. The id is the lower-cased title, so a story named `MissingRef` ends in
  `--missing-ref`.
- Stories are type-checked and linted, because `tsconfig.json` and
  `eslint.config.js` cover `.storybook/`. Vitest does not run them.
- After `npm run storybook-build`, open the index.json in the output directory
  and confirm the new id is listed. That is the only check that a story was
  not skipped.

### How a story loads a fixture

Import the JSON file and annotate it with a local interface. Do not cast an
element of `objects` with `as`: TypeScript infers optional keys from the
different object shapes in the file, and the cast fails with "not comparable".

```tsx
import fixture from '../fixtures/missing-ref.json';
import { buildTrace } from '../src/trace/build';
import { rollup } from '../src/trace/rollup';
import type { K8sEvent, K8sObject } from '../src/trace/types';

interface Fixture {
  description: string;
  objects: K8sObject[];
  events: K8sEvent[];
}

function traceOf(file: Fixture) {
  const root = file.objects.find((object) => object.kind === 'App') ?? file.objects[0];
  return rollup(buildTrace(root, file.objects, file.events));
}
```

Write one story per fixture, named after it: `Healthy`, `FailingManaged` and
`MissingRef`. Each passes a different fixture to the component. Computing the
trace in the render function is fine; the fixtures are small.

### Read the story on loopback

The browser in the sandbox reaches loopback only. Start Storybook on it:

```sh
npx storybook dev -c .storybook -p 6006 -h 127.0.0.1 --ci --no-version-updates
```

`--ci` skips the prompts and the attempt to open a browser. `--no-open` was
removed in Storybook 11 and only prints a warning.

1. Wait for "Storybook ready" in the server output.
2. Open the story alone, without the Storybook sidebar:

   ```
   http://127.0.0.1:6006/iframe.html?id=<story-id>&viewMode=story
   ```
3. Take the accessibility snapshot first and check the text: the failing leaf's
   kind, name, reason and message for `FailingManaged` and `MissingRef`, and no
   failure for `Healthy`.
4. Take one screenshot for layout and colour, and repeat with dark colour
   scheme emulated. The story id must match the one listed in index.json.
5. Stop the server by its process id before finishing. Do not kill it with a
   pattern search over command lines: the pattern also matches the shell that
   runs the search.

## 4. Run the four checks before opening a PR

`AGENTS.md`, `.github/workflows/ci.yaml` and `.github/agent-checks.yaml` run
the same steps. Run all of them on the final tree:

```sh
npm ci
npm run tsc
npm run lint
npm run test
npm run storybook-build
```

What fails most often:

- `npm run tsc` reports an unused local or parameter, because both are errors
  in `tsconfig.json`. It also covers stories in `.storybook/`.
- `npm run lint` allows zero warnings. react-hooks/exhaustive-deps is an
  error, and it covers `.storybook/` and the config files as well as `src/`.
- `npm run test` includes `src/fixtures.test.ts`, which fails when a fixture
  file is added or renamed without updating the expected list.
- `npm run storybook-build` succeeds even when a story was skipped. Check the
  story id in the index.json of the output directory, as in step 3.

When Node is not on the path, `mise install` sets up the version pinned in
`mise.toml`. To run a single step in the sandbox while fixing one failure:

```sh
agent-checks --step tsc
```

The step names are `npm-install`, `tsc`, `lint`, `test` and `storybook-build`.
A single step's result is evidence for a fix, not a verdict: run the full set
once on the head before pushing, and leave CI as the judge.

## Checklist

- [ ] The grep in step 1 prints nothing for `src/trace/`.
- [ ] New trace logic is a pure function with a fixture test and a purity test.
- [ ] The trace follows `spec.crossplane.resourceRefs` only; no claim or v1 path was added.
- [ ] A changed or new component has a story in `.storybook/` for each of `fixtures/healthy.json`, `fixtures/failing-managed.json` and `fixtures/missing-ref.json`.
- [ ] Each story id is listed in index.json after `npm run storybook-build`.
- [ ] Each story was read on loopback by accessibility snapshot and screenshot, in light and dark colour scheme.
- [ ] `npm run tsc`, `npm run lint`, `npm run test` and `npm run storybook-build` all pass on the head.
- [ ] A new or renamed fixture is listed in `src/fixtures.test.ts` and `README.md`.
