# headlamp-crossplane-trace

A Headlamp plugin for Crossplane v2 that answers one question: why is this composite resource not Ready? It lists composite resources (failing first), traces each composite down to its managed resources with rolled-up conditions and events, and feeds the same tree into Headlamp's map.

## Status

The plugin registers a `Crossplane` sidebar entry with two pages:

- the composite resource list at `/crossplane`, failing resources first, each row naming its deepest failing leaf;
- the trace page at `/crossplane/trace/:group/:version/:kind/:namespace/:name`, which shows the composite's rolled-up trace: a banner naming the deepest resource that is not Ready and a tree of every composed resource, with `Ready`/`Synced`, Warning events, and missing or unreadable resources kept in view.

Both are generic over any Crossplane v2 `CompositeResourceDefinition` and composition, and both have fixture-backed Storybook stories. The plugin also registers a Headlamp map source that draws every composite resource and what it composes, with each resource's status. It needs a Headlamp whose plugin library offers `registerMapSource`; an older Headlamp keeps the two pages and gets no map source.

## Build and install in Headlamp

```sh
npm ci
npm run build # dist/main.js, the plugin bundle Headlamp loads
```

Copy `package.json` and `dist/main.js` into a `headlamp-crossplane-trace` folder inside Headlamp's plugins directory (`.config/headlamp/plugins` under your home directory by default; `--plugins-dir` selects another one), keeping this layout:

```
<plugins directory>/headlamp-crossplane-trace/
├── package.json
└── dist/
    └── main.js
```

Then start Headlamp with the folder in place and connect it to a cluster. The bundle takes React from Headlamp's own `pluginLib` and needs nothing else from this repository, and the composite kinds come from the cluster's own `CompositeResourceDefinition`s, so the same bundle works with any Crossplane v2 XRD and composition.

## Development

Node 24 is pinned in `mise.toml` (`mise install` sets it up).

```sh
npm ci
npm run tsc             # typecheck
npm run lint            # ESLint
npm run test            # unit tests, including a smoke test over fixtures/*.json
npm run storybook-build # static Storybook in storybook-static/
npm run build           # the Headlamp plugin bundle in dist/main.js
```

`npm run build` uses `vite.plugin.config.ts`, a separate config: Vitest and Storybook do not load it. `npm run storybook` starts Storybook on <http://localhost:6006>.

## Fixtures

`fixtures/` holds three object sets captured from a Crossplane v2 cluster, each with a `description`, the cluster `objects` and any `events`:

- `healthy.json`: every composed resource is Ready and Synced.
- `failing-managed.json`: the composed Deployment is not Ready because its image cannot be pulled.
- `missing-ref.json`: the composite references an HTTPRoute that is missing from the object set.
