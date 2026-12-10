# headlamp-crossplane-trace

A Headlamp plugin for Crossplane v2 that answers one question: why is this composite resource not Ready? It lists composite resources (failing first), traces each composite down to its managed resources with rolled-up conditions and events, and feeds the same tree into Headlamp's map.

## Status

This repository is at the scaffold stage. The plugin entrypoint, the toolchain and three fixture scenarios are in place; the trace builder, the composite resource UI and the map source are still to come. `AGENTS.md` describes the intended layout.

## Development

Node 24 is pinned in `mise.toml` (`mise install` sets it up).

```sh
npm ci
npm run tsc             # typecheck
npm run lint            # ESLint
npm run test            # unit tests, including a smoke test over fixtures/*.json
npm run storybook-build # static Storybook in storybook-static/
```

`npm run storybook` starts Storybook on <http://localhost:6006>.

## Fixtures

`fixtures/` holds three object sets captured from a Crossplane v2 cluster, each with a `description`, the cluster `objects` and any `events`:

- `healthy.json`: every composed resource is Ready and Synced.
- `failing-managed.json`: the composed Deployment is not Ready because its image cannot be pulled.
- `missing-ref.json`: the composite references an HTTPRoute that is missing from the object set.
