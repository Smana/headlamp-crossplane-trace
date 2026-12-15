# Contributing

Thank you for helping to improve `headlamp-crossplane-trace`. This page is the short guide to
working on the plugin. For a security problem, read [SECURITY.md](SECURITY.md) instead of opening a
public issue.

## Prerequisites

- Node.js 24. The exact version is pinned in `mise.toml`; `mise install` sets it up. Without
  [mise](https://mise.jdx.dev/), use any Node.js 24 or later.
- npm, which comes with Node.js.

## Set up

```sh
git clone https://github.com/Smana/headlamp-crossplane-trace.git
cd headlamp-crossplane-trace
npm ci
```

## Checks

Run all of these before you push. CI runs the first four on every pull request.

```sh
npm run tsc             # typecheck, no emit
npm run lint            # ESLint, zero warnings allowed
npm run test            # Vitest, including a smoke test over fixtures/*.json
npm run storybook-build # static Storybook in storybook-static/
npm run build           # the Headlamp plugin bundle in dist/main.js
npm run package         # the plugin tarball for Headlamp's plugins directory
```

## Developing the UI

The pages render from a fixture, so you do not need a cluster to work on them:

```sh
npm run storybook
```

Storybook then runs on <http://localhost:6006>. The stories live directly in `.storybook/`, one set
for each of the composite resource list, the trace page and the map source, and each set has one
story per fixture: `Healthy`, `FailingManaged` and `MissingRef`.

To try the plugin against a real cluster, run `npm run start` to rebuild on every change, and
install the plugin as described in the [README](README.md#install).

## Architecture

The rule that keeps the plugin testable: logic is pure TypeScript in `src/trace/`, and the
components stay thin.

- **`src/trace/` holds every decision made from cluster objects.** A function there takes cluster
  objects and events and returns a new tree or rollup. It mutates nothing, and it reads neither the
  clock, nor the DOM, nor the cluster. Importing React or Headlamp there is not allowed, not even
  for a type: put the type in `src/trace/types.ts`, or pass a plain object across the boundary.
- **`src/xr/` and `src/map/` hold the React views and the code that talks to Headlamp.** They
  receive a rolled-up trace and render it, or load objects through Headlamp's `ApiProxy` and hand
  them to `src/trace/`. Keep them free of tracing logic.
- **`src/index.tsx` is the entrypoint.** It reads Headlamp's plugin library and registers the
  sidebar entry, the two routes and the map source.

### Crossplane v2 only

The plugin targets namespaced composite resources, the Crossplane v2 model:

- A composite resource is traced through `spec.crossplane.resourceRefs`, whose entries have an
  `apiVersion`, `kind` and `name`, and through `metadata.ownerReferences`.
- Do not add code for the v1 claim flow: `spec.resourceRefs` at the top level of the spec,
  `spec.claimRef`, or cluster-scoped composite resources.
- Do not name a composite kind or API group in `src/`. The plugin discovers the kinds from the
  cluster's own `CompositeResourceDefinition`s. A test, `src/hardcoding.test.ts`, fails if a source
  file under `src/` names the composite kind or group of a fixture.

### Never drop an object from a trace

A reference whose object is absent stays in the tree as `missing`. A reference whose kind the user
may not list stays in the tree as `not-readable`. A trace that quietly omits what it could not read
would look healthy when it is not.

### Testing

- Put the test of a function in `src/` next to it, named like `src/trace/build.test.ts`. Vitest only
  runs test files under `src/`.
- Load a fixture the way `src/trace/build.test.ts` does, and add a test that compares
  `JSON.stringify` of the arguments before and after the call, to prove the function is pure.
- Cover a new or changed component with a story for each fixture in `fixtures/`. A story in a
  subdirectory of `.storybook/` is skipped without an error, so after `npm run storybook-build`,
  check that its id is listed in `storybook-static/index.json`.

## Adding a fixture

A fixture under `fixtures/` is one JSON file with three keys: `description`, the cluster `objects`
and any `events`. To add one:

1. Copy the shape of the existing files: one composite resource, its `spec.crossplane.resourceRefs`
   and the objects they name.
2. Replace everything specific to the cluster the objects came from: names of clusters, companies,
   domains, registries, accounts and people. Use `example.org` subdomains, or the values the other
   fixtures use.
3. List the new file in `src/fixtures.test.ts`, which asserts the exact list of fixture names, and
   in the fixtures section of the [README](README.md#fixtures).

## Pull requests

- Keep a pull request to one change. [Conventional Commit](https://www.conventionalcommits.org/)
  prefixes in the title, such as `feat(map):` or `docs:`, are appreciated.
- Describe what the change is for, and how you checked it.
- Fill in the checklist that the pull request template provides.

By contributing, you agree that your contributions are licensed under the
[Apache-2.0 License](LICENSE).
